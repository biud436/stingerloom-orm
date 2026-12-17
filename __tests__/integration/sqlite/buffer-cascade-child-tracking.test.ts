/**
 * SQLite In-Memory: children a buffer cascade writes stay in step with
 * their rows.
 *
 * - A child a cascade inserted was never tracked, so a later edit to it was
 *   not written, and a PK findOne built a second instance for its row.
 * - A child moved from a loaded parent into a persisted one was deleted as
 *   an orphan of the parent it left.
 * - After a failed flush, a child's relation property kept the key the
 *   flush had written over its lazy accessor, and the next flush wrote that
 *   key back, even to a child put back where it was.
 * - A persisted parent's cascade skipped a child the same flush had already
 *   written as dirty, so the child stayed on its old parent.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

function shortTableName(prefix: string): string {
  return `${prefix}_${Date.now().toString().slice(-7)}`;
}

describe("[Integration] SQLite: buffer cascade children stay in step", () => {
  let conn: TestConnectionResult;
  let Album: any;
  let Track: any;
  let trackTable: string;

  beforeAll(async () => {
    const albumTable = shortTableName("bufccalbum");
    trackTable = shortTableName("bufcctrack");
    conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: true,
        logging: false,
        plugins: [bufferPlugin()],
      },
      () => {
        getScannerInstance(ColumnScanner).clear();

        @Entity({ name: albumTable })
        class AlbumEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @OneToMany(() => TrackEntity, { mappedBy: "album", cascade: true })
          tracks!: TrackEntity[];
        }

        @Entity({ name: trackTable })
        class TrackEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @ManyToOne(() => AlbumEntity, (a) => a.tracks)
          @RelationColumn({ name: "album_id", type: "int", nullable: true })
          album!: AlbumEntity;
        }

        Album = AlbumEntity;
        Track = TrackEntity;
        return { entities: [AlbumEntity, TrackEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  async function row(id: number): Promise<{ title: string; album_id: number } | undefined> {
    const rows: any[] = await conn.em.query(
      `SELECT "title", "album_id" FROM "${trackTable}" WHERE "id" = ${Number(id)}`,
    );
    return rows[0];
  }

  function newTrack(title: string): any {
    const track = new Track();
    track.title = title;
    return track;
  }

  it("tracks a child a cascade inserted into a loaded parent's collection", async () => {
    const seeded: any = await conn.em.save(Album, { title: "first" });
    const buf: WriteBuffer = (conn.em as any).buffer();
    const album: any = await buf.findOne(Album, { where: { id: seeded.id }, relations: ["tracks"] });
    const track = newTrack("intro");
    album.tracks.push(track);
    await buf.flush();

    track.title = "overture";
    await expect(buf.flush()).resolves.toMatchObject({ updates: 1 });

    expect((await row(track.id))?.title).toBe("overture");
    expect(buf.tracked()).toContain(track);
    expect(await buf.findOne(Track, { where: { id: track.id } })).toBe(track);
  });

  it("tracks the children of a persisted parent", async () => {
    const buf: WriteBuffer = (conn.em as any).buffer();
    const album = new Album();
    album.title = "second";
    const track = newTrack("opening");
    album.tracks = [track];
    buf.persist(album);
    await buf.flush();

    track.title = "prelude";
    await buf.flush();

    expect((await row(track.id))?.title).toBe("prelude");
    expect(await buf.findOne(Track, { where: { id: track.id } })).toBe(track);
  });

  it("moves a child into a persisted parent instead of deleting it as an orphan", async () => {
    const seeded: any = await conn.em.save(Album, { title: "old" });
    const kept: any = await conn.em.save(Track, { title: "single", album: seeded });
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const old: any = await buf.findOne(Album, { where: { id: seeded.id }, relations: ["tracks"] });
    const track = old.tracks[0];

    old.tracks.splice(0, 1);
    const fresh = new Album();
    fresh.title = "new";
    fresh.tracks = [track];
    buf.persist(fresh);
    await buf.flush();

    expect(await row(kept.id)).toEqual({ title: "single", album_id: fresh.id });
    expect(buf.tracked()).toContain(track);
  });

  it("keeps a child where it is put back after a failed flush", async () => {
    const a: any = await conn.em.save(Album, { title: "home" });
    const b: any = await conn.em.save(Album, { title: "away" });
    const kept: any = await conn.em.save(Track, { title: "return", album: a });
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const home: any = await buf.findOne(Album, { where: { id: a.id }, relations: ["tracks"] });
    const away: any = await buf.findOne(Album, { where: { id: b.id }, relations: ["tracks"] });
    const track = home.tracks.splice(0, 1)[0];
    away.tracks.push(track);
    let failing = true;
    buf.onFlushEvent("postUpdate", () => {
      if (failing) throw new Error("listener failed");
    });

    await expect(buf.flush()).rejects.toThrow("listener failed");

    failing = false;
    away.tracks.splice(away.tracks.indexOf(track), 1);
    home.tracks.push(track);
    await buf.flush();

    expect(await row(kept.id)).toEqual({ title: "return", album_id: a.id });
  });

  it("moves a child into a persisted parent on the retry after a failed flush", async () => {
    const a: any = await conn.em.save(Album, { title: "a" });
    const b: any = await conn.em.save(Album, { title: "b" });
    const kept: any = await conn.em.save(Track, { title: "loop", album: a });
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const first: any = await buf.findOne(Album, { where: { id: a.id }, relations: ["tracks"] });
    const second: any = await buf.findOne(Album, { where: { id: b.id }, relations: ["tracks"] });
    const track = first.tracks.splice(0, 1)[0];
    second.tracks.push(track);
    const fresh = new Album();
    fresh.title = "c";
    fresh.tracks = [newTrack("bonus")];
    buf.persist(fresh);
    let failing = true;
    buf.onFlushEvent("postUpdate", () => {
      if (failing) throw new Error("listener failed");
    });

    await expect(buf.flush()).rejects.toThrow("listener failed");
    expect(await row(kept.id)).toEqual({ title: "loop", album_id: a.id });

    failing = false;
    second.tracks.splice(second.tracks.indexOf(track), 1);
    fresh.tracks.push(track);
    await buf.flush();

    expect(await row(kept.id)).toEqual({ title: "loop", album_id: fresh.id });
  });
});
