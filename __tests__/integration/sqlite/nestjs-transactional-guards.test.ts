/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Integration test — `@Transactional()` beside the NestJS decorators of a
 * method.
 *
 * NestJS stores the guards, interceptors and route of a method as metadata on
 * the function. `@Transactional()` replaces that function, so a decorator
 * written below it was lost: the guard did not run and the row was written.
 *
 * The method is called through NestJS's own `ExternalContextCreator`, which
 * reads the metadata the way the router does.
 *
 * Runs only under INTEGRATION_TEST=true.
 */
import "reflect-metadata";
import {
  CallHandler,
  CanActivate,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Post,
  RequestMethod,
  SetMetadata,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ExternalContextCreator, Reflector } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import { Column } from "../../../src/decorators/Column";
import { Entity } from "../../../src/decorators/Entity";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { Transactional } from "../../../src/decorators/Transactional";
import { EntityManager } from "../../../src/core/EntityManager";
import { StingerloomOrmModule } from "../../../src/integration/nestjs/stingerloom-orm.module";
import { InjectEntityManager } from "../../../src/integration/nestjs/inject-entity-manager.decorator";

const RUN_INTEGRATION = process.env.INTEGRATION_TEST === "true";
const describeIf = RUN_INTEGRATION ? describe : describe.skip;

@Entity({ name: "ntg_note" })
class Note {
  @PrimaryGeneratedColumn() id!: number;
  @Column() text!: string;
}

@Injectable()
class Deny implements CanActivate {
  canActivate(): boolean {
    return false;
  }
}

/** Lets a call through when the method carries `role: "admin"`. */
@Injectable()
class NeedsAdminRole implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(context: ExecutionContext): boolean {
    return this.reflector.get<string>("role", context.getHandler()) === "admin";
  }
}

const intercepted: string[] = [];

@Injectable()
class Recorder implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    intercepted.push(context.getHandler().name);
    return next.handle();
  }
}

@Injectable()
class NoteService {
  constructor(@InjectEntityManager() private readonly em: EntityManager) {}

  @Transactional()
  @UseGuards(Deny)
  async guardBelow() {
    return this.em.save(Note, { text: "guard below" });
  }

  @UseGuards(Deny)
  @Transactional()
  async guardAbove() {
    return this.em.save(Note, { text: "guard above" });
  }

  @UseGuards(NeedsAdminRole)
  @Transactional()
  @SetMetadata("role", "admin")
  async roleBelow() {
    return this.em.save(Note, { text: "role below" });
  }

  @Transactional()
  @UseInterceptors(Recorder)
  async intercepted() {
    return this.em.save(Note, { text: "intercepted" });
  }

  @Transactional()
  @UseInterceptors(Recorder)
  async failing() {
    await this.em.save(Note, { text: "failing" });
    throw new Error("after the write");
  }

  @Transactional()
  @Post("notes")
  async route() {
    return this.em.find(Note);
  }
}

describeIf("@Transactional() beside NestJS decorators", () => {
  let moduleRef: TestingModule;
  let em: EntityManager;
  let call: (method: keyof NoteService) => Promise<any>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        StingerloomOrmModule.forRoot({
          type: "sqlite",
          database: ":memory:",
          entities: [Note],
          synchronize: true,
        } as any),
      ],
      providers: [NoteService, Deny, NeedsAdminRole, Recorder],
    }).compile();
    moduleRef.useLogger(false);
    await moduleRef.init();

    em = moduleRef.get(EntityManager);
    const service = moduleRef.get(NoteService);
    const contexts = moduleRef.get(ExternalContextCreator);
    call = (method) =>
      contexts.create(service as any, service[method] as any, method)();
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(async () => {
    intercepted.length = 0;
    await em.deleteMany(Note, (await em.find(Note)).map((note) => note.id));
  });

  it.each(["guardBelow", "guardAbove"] as const)("runs the guard of %s", async (method) => {
    await expect(call(method)).rejects.toThrow("Forbidden resource");

    expect(await em.count(Note)).toBe(0);
  });

  it("shows a guard the metadata set below it", async () => {
    await call("roleBelow");

    expect(await em.count(Note)).toBe(1);
  });

  it("runs an interceptor written below it, under the name of the method", async () => {
    await call("intercepted");

    expect(intercepted).toEqual(["intercepted"]);
    expect(await em.count(Note)).toBe(1);
  });

  it("still rolls back when the method throws", async () => {
    await expect(call("failing")).rejects.toThrow("after the write");

    expect(intercepted).toEqual(["failing"]);
    expect(await em.count(Note)).toBe(0);
  });

  it("keeps the route of a method", () => {
    const { route } = NoteService.prototype;
    expect(Reflect.getMetadata("path", route)).toBe("notes");
    expect(Reflect.getMetadata("method", route)).toBe(RequestMethod.POST);
  });
});
