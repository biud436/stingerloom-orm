# 복합 외래 키

대상 엔티티의 기본 키가 컬럼 여러 개로 이루어져 있으면 그 엔티티를 가리키는 관계에는 키 컬럼마다 조인 컬럼이 하나씩 필요합니다. 이렇게 컬럼 여러 개로 이루어진 외래 키를 **복합 외래 키**라고 합니다. 복합 외래 키는 `@RelationColumn`에 배열로 선언합니다. 배열의 항목 하나가 조인 컬럼 하나입니다. 항목에는 조인 컬럼의 이름과 그 컬럼이 참조하는 대상 컬럼을 적습니다.

```typescript
import { Entity, PrimaryColumn, PrimaryGeneratedColumn, Column, ManyToOne, OneToMany, RelationColumn } from "@stingerloom/orm";

@Entity()
export class Order {
  @PrimaryColumn({ type: "varchar", length: 8 })
  region!: string;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @OneToMany(() => Line, { mappedBy: "order" })
  lines!: Line[];
}

@Entity()
export class Line {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => Order, (order) => order.lines)
  @RelationColumn([
    { name: "order_region", referencedColumn: "region" },
    { name: "order_no", referencedColumn: "orderNo" },
  ])
  order!: Order | null;
}
```

주문 `("kr", 1)`과 `("kr", 2)`는 지역이 같습니다. `order` 관계는 조회, 쓰기, cascade에서 `order_region`과 `order_no`를 모두 비교합니다. 그래서 한 주문에 속한 `Line`이 다른 주문의 `Line`과 섞이지 않습니다.

다른 관계 문서는 컬럼 하나로 된 외래 키를 기준으로 설명합니다. 그 내용은 배열로 선언한 관계에도 똑같이 적용됩니다. 예외는 이 문서 끝의 [제한 사항](#제한-사항)에 있습니다. 관계를 선언하고 로드하는 방법은 [관계](./relations.md)에 있습니다. cascade 설명은 [관계 문서의 Cascade 절](./relations.md#cascade-부모와-함께-저장-삭제)에 있습니다. Unit of Work 설명은 [쓰기 버퍼](./write-buffer.md)에 있습니다.

## 컬럼 선언

- **선언 위치:** `@ManyToOne`과 소유 측 `@OneToOne`에 선언합니다. 이 관계를 가리키는 `@OneToMany`와 역방향 측 `@OneToOne`에는 따로 선언할 것이 없습니다. `@ManyToMany`는 양쪽 어디에도 복합 기본 키를 가진 엔티티를 쓰지 못합니다.
- **항목:** 항목마다 `name`과 `referencedColumn`이 필요합니다. `referencedColumn`에는 대상의 컬럼 이름(`order_no`)이나 속성 이름(`orderNo`)을 적습니다.
- **전체 키:** 배열에는 대상의 기본 키 컬럼을 빠짐없이 한 번씩 적습니다. 기본 키의 일부만 적거나 다른 컬럼을 적으면 `register()`가 `SCHEMA_ERROR`로 거부합니다.
- **타입:** 각 조인 컬럼은 참조하는 대상 컬럼의 타입을 따릅니다. 항목에 `type`을 적으면 그 타입을 씁니다. 조인 컬럼은 기본적으로 NULL을 허용합니다. 항목에 `nullable: false`를 적으면 그 컬럼은 NULL을 허용하지 않습니다.
- **컬럼 하나를 가리키는 옵션:** 관계의 `references` 옵션이나 `fkProperty`를 배열과 함께 지정하면 `register()`가 거부합니다. 키 전체를 나타내는 컬럼이나 속성이 하나로 정해지지 않기 때문입니다.

항목이 하나인 배열은 그 항목을 배열로 감싸지 않고 넘긴 것과 같습니다.

`synchronize`가 스키마를 생성할 때는 복합 기본 키를 컬럼 하나로 참조하는 관계를 `register()`가 거부합니다. 에러 메시지에는 대신 선언할 배열이 나옵니다.

## 생성되는 DDL

외래 키 제약 조건은 모든 조인 컬럼을 대상 엔티티의 기본 키 순서대로 묶습니다. 배열에 다른 순서로 적어도 같은 제약 조건이 생성됩니다. MySQL과 MariaDB는 참조하는 키와 순서가 같은 외래 키만 허용하기 때문입니다.

```sql
CREATE TABLE "line" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "order_region" TEXT(8) NULL,
  "order_no" INTEGER NULL,
  CONSTRAINT "fk_line_1c785028" FOREIGN KEY ("order_region", "order_no")
    REFERENCES "order" ("region", "order_no")
);
```

관계가 소유 측 `@OneToOne`이면 모든 조인 컬럼을 묶은 고유 인덱스도 생성합니다. 그래서 주문 하나를 가리키는 행은 많아야 하나입니다. `migrate:generate`도 테이블을 생성하는 마이그레이션에 같은 제약 조건을 포함합니다.

## 컬럼 읽기와 쓰기

엔티티가 `@Column`으로 선언한 조인 컬럼은 그 데코레이터를 붙인 속성으로 읽고 씁니다. 선언하지 않은 조인 컬럼은 컬럼 이름으로 읽고 씁니다.

```typescript
const [line] = await em.find(Line);
// 값은 인스턴스에 있지만 클래스 타입에는 없습니다.
(line as any).order_region; // "kr"
(line as any).order_no;     // 2
```

조인 컬럼을 클래스 타입에 속성으로 두려면 그 컬럼을 `@Column`으로 선언합니다.

```typescript
@Column({ type: "varchar", length: 8, name: "order_region", nullable: true })
orderRegion!: string | null;

@Column({ type: "int", name: "order_no", nullable: true })
orderNo!: number | null;

@ManyToOne(() => Order, (order) => order.lines)
@RelationColumn([
  { name: "order_region", referencedColumn: "region" },
  { name: "order_no", referencedColumn: "orderNo" },
])
order!: Order | null;
```

관계 속성으로 조인 컬럼 값을 지정하려면 `order`에 관련 엔티티를 넘깁니다. 키 속성만 담은 객체를 넘겨도 됩니다. `null`을 넘기면 조인 컬럼을 모두 NULL로 저장합니다. 다만 [공유 컬럼](#공유-컬럼)은 NULL로 바꾸지 않습니다.

```typescript
await em.save(Line, { order: { region: "kr", orderNo: 2 } });
await em.save(Line, { id: 1, order: null });
```

`order: 2` 같은 값 하나로는 컬럼 여러 개로 된 키를 나타내지 못합니다. 키 속성의 일부만 담은 객체도 마찬가지입니다. 두 경우 모두 `InvalidQueryError`로 거부합니다.

## 기본 키에 속한 조인 컬럼

조인 컬럼이 엔티티 자신의 기본 키에 속할 수도 있습니다. 아래 `OrderItem`은 매장, 주문 번호, 줄 번호로 식별합니다. 그리고 매장과 주문 번호가 가리키는 주문에 속합니다. 이런 컬럼은 `@PrimaryColumn`으로 한 번만 선언합니다. 관계에는 같은 컬럼 이름을 적습니다.

```typescript
@Entity()
export class StoreOrder {
  @PrimaryColumn({ type: "int", name: "store_id" })
  storeId!: number;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @OneToMany(() => OrderItem, { mappedBy: "order", cascade: true })
  items!: OrderItem[];
}

@Entity()
export class OrderItem {
  @PrimaryColumn({ type: "int", name: "store_id" })
  storeId!: number;

  @PrimaryColumn({ type: "int", name: "order_no" })
  orderNo!: number;

  @PrimaryColumn({ type: "int", name: "line_no" })
  lineNo!: number;

  @ManyToOne(() => StoreOrder, (order) => order.items)
  @RelationColumn([
    { name: "store_id", referencedColumn: "storeId", nullable: false },
    { name: "order_no", referencedColumn: "orderNo", nullable: false },
  ])
  order!: StoreOrder;
}
```

ORM은 이 테이블에 `store_id`, `order_no`, `line_no`를 묶은 기본 키 하나를 생성합니다. 그리고 `store_id`와 `order_no`를 묶은 외래 키 하나를 생성합니다. 매장 1과 매장 2에 모두 42번 주문이 있어도 됩니다. 반면 자기 매장에 없는 주문을 가리키는 `OrderItem`은 데이터베이스가 거부합니다. 키 속성과 관계는 같은 컬럼에 값을 저장합니다. 그래서 키 속성의 값과 관계의 값은 일치해야 합니다. 자세한 규칙은 [공유 컬럼](#공유-컬럼)에 있습니다. cascade로 새 `OrderItem`을 삽입하면 그 `store_id`와 `order_no`는 주문에서 채웁니다.

## 공유 컬럼

**공유 컬럼**은 엔티티의 기본 키나 다른 관계의 키에도 속한 조인 컬럼입니다. ORM은 공유 컬럼에 값을 한 번만 씁니다. 관계 하나를 `null`로 지워도 공유 컬럼은 비우지 않습니다. 그리고 공유 컬럼에 다른 값을 주는 관련 엔티티를 지정하면 쓰기를 거부합니다.

여러 테넌트의 행을 한 테이블에 두면 모든 키를 테넌트로 시작하는 경우가 많습니다. 아래 `Category`는 테넌트와 id로 식별합니다. 부모 카테고리도 같은 테넌트에 속합니다.

```typescript
@Entity()
export class Category {
  @PrimaryColumn({ type: "int", name: "tenant_id" })
  tenantId!: number;

  @PrimaryColumn({ type: "int" })
  id!: number;

  @ManyToOne(() => Category, (category) => category.children)
  @RelationColumn([
    { name: "tenant_id", referencedColumn: "tenantId" },
    { name: "parent_id", referencedColumn: "id" },
  ])
  parent!: Category | null;

  @OneToMany(() => Category, { mappedBy: "parent", cascade: true })
  children!: Category[];
}
```

- **지우기:** `parent: null`은 `parent_id`만 NULL로 저장합니다. `tenant_id`는 행을 식별하는 값이므로 그대로 둡니다. 데이터베이스는 NULL이 든 외래 키를 검사하지 않습니다. 이 관계는 `null`로 읽힙니다. 앞의 `OrderItem`처럼 관계의 조인 컬럼이 모두 공유 컬럼이면 `null`은 아무 값도 바꾸지 않습니다.
- **다른 값:** 관련 엔티티가 공유 컬럼에 주는 값은 기본 키 속성의 값과 같아야 합니다. 다른 관계의 관련 엔티티가 주는 값과도 같아야 합니다. 값이 다르면 쓰기는 `InvalidQueryError`로 실패합니다. 예를 들어 `(1, 11)` 카테고리를 `parent: { tenantId: 2, id: 20 }`로 저장하면 행이 `(2, 11)`로 옮겨집니다. 그래서 ORM은 이 저장을 거부합니다. 이 카테고리를 `(2, 20)` 카테고리의 `children`에 넣어 저장하는 경우도 거부합니다. `save()`, `saveMany()`, `insertMany()`, `upsert()`, `batchUpsert()`, cascade, 쓰기 버퍼는 모두 이 규칙을 검사합니다.
- **새 행:** 공유 컬럼에 해당하는 기본 키 속성이 비어 있으면 ORM은 관련 엔티티의 값으로 채웁니다. cascade로 자식을 삽입하면 각 자식은 부모의 테넌트를 받습니다.
- **관계 두 개:** `Line`이 주문 관계와 상품 관계를 모두 가진다고 가정합니다. 주문과 상품은 모두 `Line`과 같은 테넌트에 속합니다. 그러면 주문 관계의 키와 상품 관계의 키에 모두 `tenant_id`가 들어갑니다. `order: null`을 저장해도 `tenant_id`는 상품 관계에 남습니다. 그리고 테넌트가 서로 다른 주문과 상품을 주면 저장을 거부합니다.

앞의 `orderRegion`처럼 조인 컬럼을 되풀이할 뿐인 `@Column`은 공유 컬럼이 아닙니다. 이런 속성의 값은 관련 엔티티의 값으로 덮어씁니다.

## 데코레이터 없는 선언

`defineEntity()`와 `EntitySchema`에서도 `relationColumn`에 같은 배열을 넘깁니다.

```typescript
const Line = defineEntity("line", {
  id: t.int().primary().generated(),
  order: t.manyToOne(() => Order, {
    relationColumn: [
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "orderNo" },
    ],
  }),
});
```

`em.getRelationMetadata(Line)`이 반환하는 `joinColumns`에는 조인 컬럼이 모두 들어 있습니다. `joinColumn`에는 그중 첫 컬럼이 들어 있습니다.

## 기존 데이터베이스

- **인트로스펙션:** `stingerloom introspect`는 생성 대상 테이블의 기본 키 전체를 참조하는 복합 외래 키마다 조인 컬럼을 배열로 선언한 관계를 생성합니다. 기본 키에 속한 조인 컬럼은 앞의 예처럼 `@PrimaryColumn`으로도 선언합니다. 자세한 내용은 [인트로스펙션](./introspection.md#복합-외래-키)에 있습니다.
- **기존 테이블:** PostgreSQL과 MySQL / MariaDB에서는 `synchronize`와 `migrate:generate`가 이미 있는 테이블에 제약 조건을 추가합니다. `onDelete`나 `onUpdate`가 바뀌면 제약 조건을 교체합니다. SQLite는 기존 테이블에 제약 조건을 추가하지 못합니다. 그래서 SQLite에서는 `migrate:generate`가 테이블을 다시 생성합니다. 반면 `synchronize`는 컬럼만 추가하고 제약 조건은 추가하지 않습니다.

## 제한 사항

- 대상의 기본 키 전체를 참조하지 않는 복합 외래 키는 선언하지 못합니다. `stingerloom introspect`는 이런 외래 키의 조인 컬럼을 일반 컬럼으로 남깁니다. 그리고 선언하지 못한 제약 조건을 알립니다.
- `@UniqueIndex`, `@Index`, upsert의 충돌 컬럼에는 관계 이름 대신 컬럼 이름을 적습니다. 예를 들면 `@UniqueIndex(["order_region", "order_no"])`입니다.
- `onDelete: "SET NULL"`은 외래 키의 조인 컬럼을 공유 컬럼까지 모두 NULL로 바꿉니다. 그래서 기본 키와 컬럼을 공유하는 관계에서는 이 삭제가 NOT NULL 오류로 실패합니다.
