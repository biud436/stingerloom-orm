# EntityManager: 조회 & 페이지네이션

EntityManager의 읽기 기능에는 컬럼 고르기, 정렬, 필터, 페이지네이션 전략, 집계, 쿼리 분석이 있습니다.

기본 CRUD는 [CRUD 기본](./entity-manager.md)에 있고 쓰기와 트랜잭션은 [쓰기 & 트랜잭션](./entity-manager-writes.md)에 있습니다.

---

## 쿼리 동작 방식

`em.find()` 한 줄을 호출했을 때 내부에서 어떤 일이 벌어지는지 먼저 알아 두면 각 기능을 이해하기 쉽습니다.

ORM이 존재하는 이유는 하나입니다. 개발자는 객체로 생각하고 데이터베이스는 테이블로 생각합니다. ORM은 이 간극을 메웁니다. `em.find(User, { where: { name: "Alice" } })`를 쓰면 ORM은 이 객체 기반 요청을 SQL로 바꿔 데이터베이스로 보냅니다. 그리고 결과 행을 다시 TypeScript 객체로 바꿉니다.

전체 흐름은 다음과 같습니다.

```
Your code                    ORM internals                    Database
─────────                    ─────────────                    ────────
em.find(User, {        →     Build SQL string           →     SELECT "id", "name", "email"
  where: { name: "Alice" }   using sql-template-tag           FROM "user"
})                           (all values parameterized)       WHERE "name" = $1
                                                              ── parameters: ['Alice']

                       ←     Deserialize rows            ←    Returns rows:
User[] objects               into User class instances         [{ id: 1, name: 'Alice', ... }]
```

두 가지를 눈여겨볼 만합니다.

1. **값을 SQL 문자열에 직접 이어 붙이지 않습니다.** `"Alice"`는 파라미터 플레이스홀더로 들어갑니다. PostgreSQL에서는 `$1`이고 MySQL에서는 `?`입니다. 데이터베이스가 "코드"와 "데이터"를 따로 처리하므로 이 구조가 SQL 인젝션을 막습니다.

2. **테이블 이름과 컬럼 이름은 다이얼렉트마다 다른 방식으로 감쌉니다.** PostgreSQL은 큰따옴표(`"user"`)를 쓰고 MySQL은 백틱(`` `user` ``)을 씁니다. ORM이 현재 드라이버에 맞춰 자동으로 처리하므로 호출하는 쪽에서는 신경 쓸 필요가 없습니다.

아래의 모든 기능은 결국 어떤 SQL을 만들지 제어하는 수단입니다.

---

## 특정 컬럼 선택 (SELECT)

`find()`와 `findOne()`은 기본적으로 모든 컬럼을 조회합니다. `SELECT *`와 같습니다. 편하지만 몇 개만 필요할 때는 낭비입니다. `User`에 컬럼이 20개인데 API가 `id`와 `name`만 반환한다면 행마다 쓸모없는 컬럼 18개가 네트워크로 넘어옵니다.

`select` 옵션은 조회할 컬럼을 정확히 지정합니다.

### 배열 방식

```typescript
const users = await em.find(User, {
  select: ["id", "name", "email"],
});
```

생성되는 SQL (PostgreSQL):
```sql
SELECT "id", "name", "email" FROM "user"
```

생성되는 SQL (MySQL):
```sql
SELECT `id`, `name`, `email` FROM `user`
```

### 객체 방식

```typescript
const users = await em.find(User, {
  select: { id: true, name: true, email: true },
});
```

생성되는 SQL은 완전히 같습니다. 컬럼이 많을 때는 객체 방식이 더 읽기 편하다고 느끼는 사람도 있습니다. 쿼리는 같으므로 원하는 방식을 쓰면 됩니다.

### 선택하지 않은 컬럼

결과 타입에는 고른 속성과 엔티티의 메서드만 남습니다. 객체는 여전히 `User` 인스턴스입니다. 하지만 고르지 않은 컬럼을 읽으려 하면 `undefined`를 받지 않고 컴파일 에러가 납니다.

```typescript
const users = await em.find(User, { select: ["id", "name"] });
//    ^? Pick<User, "id" | "name" | "greet">[]

users[0].name;      // string
users[0].password;  // 컴파일 에러: 선택하지 않은 컬럼
```

객체 형식(`{ id: true, name: true }`)도 같은 방식으로 타입을 좁힙니다. `false`인 항목은 빠집니다. `findOne()`, `findOneOrFail()`, `findAndCount()`, `findWithPage()`, `stream()`, `streamBatch()`와 리포지토리의 같은 메서드도 마찬가지입니다. 속성을 전부 적으면 엔티티 타입이 그대로 나옵니다. 함께 로드한 관계와 `withCount`로 센 개수도 타입에 남습니다. 좁혀진 타입은 `FindResult<T, S, R, W>`라는 이름으로 export됩니다.

옵션을 `FindOption<User>` 타입으로 선언한 코드나 받은 옵션을 그대로 넘기는 제네릭 코드는 계속 `User[]`를 받습니다. 타입만으로는 어떤 컬럼을 골랐는지 알 수 없기 때문입니다.

```typescript
function load<T>(entity: ClazzType<T>, options: FindOption<T>): Promise<T[]> {
  return em.find(entity, options);  // 여전히 T[]
}
```

ORM이 관계를 짝지으려고 따로 읽는 기본 키는 런타임 객체에는 들어 있지만 좁혀진 타입에는 없습니다. 이 기본 키는 아래에서 설명합니다.

### select와 relations 함께 쓰기

예외가 하나 있습니다. `relations`에 OneToMany, ManyToMany(양쪽 모두), OneToOne의 역방향 측(inverse side)이 들어 있으면 `select`에서 기본 키를 빼도 기본 키를 함께 조회합니다. 이런 관계는 JOIN하지 않고 두 번째 쿼리로 로드합니다. 그 쿼리는 부모 행마다 기본 키로 자식 행을 짝짓습니다. 그래서 부모 행에 키가 있어야 합니다. 이렇게 조회한 키는 반환된 객체에도 그대로 남습니다.

```typescript
const users = await em.find(User, {
  select: ["name"],
  relations: ["posts"], // OneToMany
});
// users[0] → { id: 1, name: "Alice", posts: [...] }
```

```sql
SELECT "name", "id" FROM "user";
SELECT ... FROM "post" WHERE "author_id" IN (1, 2);  -- 위에서 읽은 id
```

`select: { id: false, name: true }`처럼 명시적으로 뺀 경우에도 키를 추가합니다. 복합 키라면 키 컬럼을 전부 추가합니다. ManyToOne 관계와 OneToOne의 소유 측(owning side)은 같은 SQL 문에 JOIN되므로 아무것도 추가하지 않습니다. 빈 `select`(`[]`, `{}`, `{ id: false }`)는 여전히 에러입니다. 컬럼을 하나도 요청하지 않았기 때문입니다. 기본 키가 원래 적으려던 컬럼을 대신하지는 않습니다.

관련 엔티티도 일부 컬럼만 읽으려면 `relations` 객체 형식에서 관계마다 `select`를 따로 적으세요. 자세한 내용은 [관계의 컬럼 고르기](./relations.md#관계의-컬럼-고르기)를 참고하세요.

```typescript
const posts = await em.find(Post, {
  select: ["title"],
  relations: { author: { select: ["name"] } },
});
```

`select` 객체 형식의 값은 속성마다 `true`나 `false`입니다. `select: { author: { ... } }`처럼 그 자리에 객체를 중첩하면 `InvalidQueryError`를 던집니다. 이 에러는 관계 쪽 `select`를 쓰라고 안내합니다.

행을 합치는 읽기는 이런 관계와 함께 쓸 수 없습니다. 합쳐진 행에는 자식 행을 짝지을 부모가 하나로 정해지지 않기 때문입니다. 두 경우 모두 SQL을 실행하기 전에 `InvalidQueryError`를 던집니다.

- 기본 키 컬럼을 전부 적지 않은 `groupBy`: `select`에 무엇이 적혀 있든 마찬가지입니다. 그룹으로 묶인 행이 가진 키는 그룹 구성원 가운데 임의의 한 행의 키이기 때문입니다.
- 기본 키를 뺀 `select`에 붙은 `distinct: true`: 키를 추가하면 DISTINCT가 제거하는 행이 달라집니다.

```typescript
// InvalidQueryError: Cannot load "posts" for entity "User" in a "distinct" read
// whose "select" omits primary key column "id". ...
await em.find(User, { select: ["name"], distinct: true, relations: ["posts"] });

// InvalidQueryError: ... in a "groupBy" read whose grouping omits primary key column "id".
// select에 "id"를 적어도 달라지지 않습니다. 그룹 하나에 임의의 id가 하나씩이기 때문입니다.
await em.find(User, { select: ["id", "name"], groupBy: ["name"], relations: ["posts"] });

// 동작함: 기본 키가 그룹 기준에 들어 있으므로 자동으로 선택됩니다
await em.find(User, { select: ["name"], groupBy: ["id", "name"], relations: ["posts"] });
```

[쓰기 버퍼](./write-buffer.md)에는 주의할 점이 하나 있습니다. 버퍼에서 `select` 읽기는 정규(canonical) 읽기가 아닙니다. 그래서 Identity Map이 이미 그 행을 추적하고 있으면 `buf.find()`는 방금 조회한 행 대신 추적 중인 인스턴스를 반환합니다. 이번 읽기가 로드한 관계는 그 인스턴스에 붙지 않습니다. 관계는 추적 중인 인스턴스에서 읽으세요. `await user.posts`로 지연 로딩됩니다. 아니면 `select` 없는 전체 읽기를 쓰세요.

---

## 정렬: orderBy

`orderBy`가 없으면 데이터베이스는 결과 순서를 보장하지 않습니다. 대부분의 데이터베이스가 삽입 순서대로 반환하는 것처럼 보여서 순서가 안정적이라고 착각하기 쉽습니다. 하지만 테이블을 재구축하거나 병렬 쿼리가 한 번 실행되면 순서가 갑자기 바뀔 수 있습니다. 순서가 중요하다면 반드시 `orderBy`를 지정하세요.

### 단일 컬럼

```typescript
const users = await em.find(User, {
  orderBy: { createdAt: "DESC" },
});
```

```sql
SELECT * FROM "user"
ORDER BY "createdAt" DESC
```

`DESC`는 최신 순(내림차순)이고 `ASC`는 오래된 순(오름차순)입니다.

### 복수 컬럼

```typescript
const users = await em.find(User, {
  orderBy: { role: "ASC", name: "ASC" },
});
```

```sql
SELECT * FROM "user"
ORDER BY "role" ASC, "name" ASC
```

데이터베이스는 첫 번째 키로 먼저 정렬하고 값이 같으면 두 번째 키로 정렬합니다. 그래서 `"admin"` 사용자끼리 묶이고 그 안에서 이름의 알파벳순으로 정렬됩니다.

### 컬럼 이름 대신 엔티티 속성 이름을 쓰는 이유

실제 데이터베이스 컬럼이 `created_at`이어도 `orderBy: { createdAt: "DESC" }`로 씁니다. ORM은 엔티티 정의의 `@Column({ name: "created_at" })` 메타데이터로 속성 이름을 컬럼 이름에 자동으로 매핑합니다. 그래서 애플리케이션 코드가 데이터베이스 스키마에서 분리됩니다.

---

## DISTINCT

쿼리 결과에 중복 행이 있는데 고유한 값만 필요할 때 씁니다. `DISTINCT`는 결과를 반환하기 전에 중복을 제거합니다.

```typescript
const uniqueCities = await em.find(User, {
  select: ["city"],
  distinct: true,
});
```

```sql
SELECT DISTINCT "city" FROM "user"
```

`user` 테이블에 행이 1000개 있어도 도시가 15개뿐이라면 행 15개만 반환됩니다.

### 다중 컬럼 DISTINCT

`DISTINCT`는 컬럼 하나가 아니라 행 전체에 적용됩니다. 여러 컬럼을 선택하면 선택한 컬럼이 *모두* 일치할 때만 중복으로 처리합니다.

```typescript
const combos = await em.find(Product, {
  select: ["category", "status"],
  distinct: true,
});
```

```sql
SELECT DISTINCT "category", "status" FROM "product"
```

이 쿼리는 고유한 `(category, status)` 조합을 반환합니다. `("electronics", "active")`와 `("electronics", "archived")`는 `status`가 다르므로 둘 다 포함됩니다.

PostgreSQL의 `DISTINCT ON` 같은 컬럼 수준의 중복 제거가 필요하면 [쿼리 빌더](./query-builder.md)를 쓰세요.

---

## WHERE 필터

작성하는 쿼리는 거의 모두 `where` 절을 씁니다. Stingerloom은 raw SQL 없이도 다양한 조건을 표현하도록 연산자를 풍부하게 제공합니다.

### 기본 개념

`where` 객체는 규칙의 집합입니다. 각 규칙은 "이 컬럼이 이 값인 행"을 뜻합니다. 가장 단순한 형태는 동등 비교입니다.

```typescript
const users = await em.find(User, {
  where: { name: "Alice" },
});
```

```sql
SELECT * FROM "user"
WHERE "name" = $1
-- parameters: ['Alice']
```

필드를 여러 개 넣으면 `AND`로 결합됩니다. 그래서 모든 조건이 참이어야 합니다.

```typescript
const users = await em.find(User, {
  where: { name: "Alice", status: "active" },
});
```

```sql
SELECT * FROM "user"
WHERE "name" = $1 AND "status" = $2
-- parameters: ['Alice', 'active']
```

이것이 기본입니다. 아래의 모든 내용은 이 기본 위에 쌓입니다.

### 단축형: findBy / findOneBy

`where`만 필요하고 `select`, `orderBy`, `relations`, 페이지네이션이 없다면 `{ where: ... }`로 감싸는 것은 군더더기입니다. `findBy`와 `findOneBy`는 필터를 바로 받습니다. `delete`, `update`와 같은 필터 우선 형태입니다.

```typescript
// 아래 두 호출은 같습니다
const a = await em.find(User, { where: { status: "active" } });
const b = await em.findBy(User, { status: "active" });

// 단건
const user = await em.findOneBy(User, { id: 1 });
```

내부에서 `find`와 `findOne`에 위임하므로 where 객체는 같은 연산자를 그대로 받습니다. 배열은 `OR`로 처리합니다. 필터 외의 옵션이 필요해지면 그때 전체 `find`나 `findOne` 형태로 바꾸면 됩니다.

### 비교 연산자

동등 비교만으로는 부족할 때가 있습니다. 18세보다 나이가 많은 사용자를 찾으려면 `>` 비교가 필요합니다. 이때는 일반 값 대신 **연산자 객체**를 넘깁니다.

```typescript
const users = await em.find(User, {
  where: {
    age: { gt: 18 },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "age" > $1
-- parameters: [18]
```

비교 연산자는 다음과 같습니다.

| 연산자 | SQL | 예시 | 생성되는 WHERE |
|--------|-----|------|----------------|
| `eq` | `=` | `{ age: { eq: 25 } }` | `"age" = 25` |
| `ne` | `!=` | `{ status: { ne: "deleted" } }` | `"status" != 'deleted'` |
| `gt` | `>` | `{ age: { gt: 18 } }` | `"age" > 18` |
| `gte` | `>=` | `{ score: { gte: 60 } }` | `"score" >= 60` |
| `lt` | `<` | `{ age: { lt: 65 } }` | `"age" < 65` |
| `lte` | `<=` | `{ age: { lte: 100 } }` | `"age" <= 100` |

참고: 일반 값 `{ age: 25 }`와 `{ age: { eq: 25 } }`는 같은 SQL을 생성합니다. 다른 연산자와 형태를 맞추고 싶을 때 `eq`를 명시적으로 쓰면 됩니다.

### 하나의 필드에 여러 연산자 결합

같은 필드에 연산자를 여러 개 써도 됩니다. 연산자는 AND로 결합됩니다.

```typescript
const users = await em.find(User, {
  where: {
    age: { gt: 18, lte: 65 },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "age" > $1 AND "age" <= $2
-- parameters: [18, 65]
```

이것은 "나이가 18 초과이면서 65 이하"라는 범위 쿼리입니다. 연산자마다 조건을 하나씩 생성하고 AND로 연결합니다.

### 집합 연산자: in, notIn, between

값 목록이나 범위를 검사해야 할 때 씁니다.

**IN: "이 중 하나인가요?"**

```typescript
const users = await em.find(User, {
  where: {
    role: { in: ["admin", "editor"] },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "role" IN ($1, $2)
-- parameters: ['admin', 'editor']
```

`role = 'admin' OR role = 'editor'`와 같습니다. 하지만 더 간결하고 데이터베이스가 최적화하기도 쉽습니다.

**NOT IN: "이 중 아무것도 아닌가요?"**

```typescript
const users = await em.find(User, {
  where: {
    status: { notIn: ["banned", "deleted"] },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "status" NOT IN ($1, $2)
-- parameters: ['banned', 'deleted']
```

**BETWEEN: "이 범위 안에 있나요?"**

```typescript
const users = await em.find(User, {
  where: {
    score: { between: [60, 100] },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "score" BETWEEN $1 AND $2
-- parameters: [60, 100]
```

`BETWEEN`은 양쪽 끝을 포함합니다. 그래서 60과 100도 매칭됩니다. `score >= 60 AND score <= 100`과 같습니다.

### 축약형: 배열을 일반 값으로 전달

`IN`에는 편리한 축약형이 있습니다. `{ in: [...] }`로 감싸지 않고 배열을 값으로 직접 넘기면 ORM이 IN 절로 처리합니다.

```typescript
const users = await em.find(User, {
  where: { id: [1, 2, 3] },
});
```

```sql
SELECT * FROM "user"
WHERE "id" IN ($1, $2, $3)
-- parameters: [1, 2, 3]
```

연산자 객체가 추가되기 전부터 있던 하위 호환 문법입니다.

### 문자열 연산자: 텍스트 내 검색

SQL의 `LIKE` 연산자는 문자열 안의 패턴을 매칭합니다. 와일드카드 `%`는 "임의의 문자열"을 뜻하고 `_`는 "임의의 문자 하나"를 뜻합니다. Stingerloom은 두 수준의 추상화를 제공합니다.

**저수준: `like`와 `notLike`**

와일드카드를 포함한 전체 패턴을 직접 작성합니다.

```typescript
const users = await em.find(User, {
  where: {
    name: { like: "%alice%" },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "name" LIKE $1
-- parameters: ['%alice%']
```

"alice"가 들어간 모든 값에 매칭됩니다. "alice", "Alice in Wonderland", "malice"가 그 예입니다. 양쪽의 `%`는 앞뒤에 무엇이 와도 된다는 뜻입니다.

```typescript
const users = await em.find(User, {
  where: {
    bio: { notLike: "%spam%" },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "bio" NOT LIKE $1
-- parameters: ['%spam%']
```

**고수준: `contains`, `startsWith`, `endsWith`**

더 안전하고 편리합니다. ORM이 `%` 와일드카드를 자동으로 추가하고 검색어 안의 `%`나 `_`도 이스케이프합니다.

```typescript
const users = await em.find(User, {
  where: {
    email: { contains: "gmail" },
    username: { startsWith: "admin" },
    domain: { endsWith: ".com" },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "email" LIKE $1 ESCAPE $2 AND "username" LIKE $3 ESCAPE $4 AND "domain" LIKE $5 ESCAPE $6
-- parameters: ['%gmail%', '\', 'admin%', '\', '%.com', '\']
```

이스케이프가 왜 중요할까요? 사용자가 "50%"를 검색한다고 가정합니다. raw `like`로 쓴 `{ like: "%50%%" }`는 모호합니다. 세 번째 `%`가 와일드카드인지 리터럴인지 분명하지 않기 때문입니다. `contains`에는 `{ contains: "50%" }`만 쓰면 됩니다. 그러면 ORM이 `%50\%%`로 이스케이프해 리터럴 "50%"에 매칭합니다.

세 연산자는 패턴과 함께 `ESCAPE '\'`를 보냅니다. SQLite의 `LIKE`에는 따로 지정하지 않으면 이스케이프 문자가 없습니다. 그래서 이 절이 있어야 세 다이얼렉트가 같은 행을 찾습니다. raw `like`와 `notLike`는 적은 패턴을 그대로 보내고 `ESCAPE` 절을 붙이지 않습니다.

**대소문자 무시 검색: `ilike`**

```typescript
const users = await em.find(User, {
  where: {
    name: { ilike: "%alice%" },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "name" ILIKE $1
-- parameters: ['%alice%']
```

`ILIKE`는 대소문자를 무시하는 PostgreSQL 확장입니다. "Alice", "ALICE", "alice"가 모두 매칭됩니다. MySQL의 `LIKE`는 콜레이션에 따라 다르지만 기본적으로 대소문자를 구분하지 않습니다. 그래서 `ilike`는 PostgreSQL에서만 필요합니다. MySQL, MariaDB, SQLite에서 `ilike`를 쓰면 `LIKE`를 보냅니다.

### NULL 연산자

SQL에서 `NULL`은 특별합니다. `NULL`은 값이 아니라 값이 없다는 표시입니다. 그래서 `=`로 비교하지 못합니다. SQL에서 `WHERE deleted_at = NULL`은 행을 하나도 반환하지 않습니다. 대신 `IS NULL`을 써야 합니다.

Stingerloom은 이 차이를 자동으로 처리합니다. NULL을 확인하는 방법은 두 가지입니다.

```typescript
// 축약형: null을 직접 전달
const users = await em.find(User, {
  where: { deletedAt: null },
});

// 명시적: isNull 연산자 사용
const users = await em.find(User, {
  where: { deletedAt: { isNull: true } },
});
```

두 방법 모두 다음 SQL을 생성합니다.
```sql
SELECT * FROM "user"
WHERE "deletedAt" IS NULL
```

컬럼이 null이 아닌 행을 찾으려면 다음처럼 씁니다.

```typescript
const users = await em.find(User, {
  where: { bio: { isNull: false } },
});
```

```sql
SELECT * FROM "user"
WHERE "bio" IS NOT NULL
```

### undefined 값

`where`에서 `null`과 `undefined`는 뜻이 다릅니다. `null`은 질문의 대상이 되는 값이라 `IS NULL`이 됩니다. 반면 `undefined`는 키가 없는 것으로 취급합니다. 그래서 그 필드는 아예 적지 않은 것처럼 쿼리에서 빠집니다.

```typescript
// 아래 두 줄은 같은 SQL을 만듭니다.
await em.find(User, { where: { role: "admin", score: undefined } });
await em.find(User, { where: { role: "admin" } });
```

이 규칙은 목록 조회의 선택적 필터에는 편합니다. 하지만 그 밖의 자리에서는 위험합니다. 그래서 조건이 빠졌을 때 결과가 좁아지지 않고 아예 달라지는 형태는 ORM이 거부합니다.

필드를 적었지만 값이 전부 undefined인 where는 단건 조회에서 거부됩니다. `findOne`, `findOneBy`, `findOneOrFail`, `findOneByOrFail`, `exists`가 `InvalidQueryError`를 던집니다. 조건이 전부 사라지면 `SELECT ... LIMIT 1`에 필터가 하나도 남지 않기 때문입니다. 그러면 아무 행이나 읽게 되고 `exists()`는 "테이블이 비어 있지 않다"고 대답합니다.

```typescript
const id: number | undefined = req.params.id;

await em.findOne(User, { where: { id } });
// InvalidQueryError: Every value in the "where" passed to findOne() for entity
// "User" is undefined (id) — the query would read an arbitrary row.
```

필터를 쓰지 않겠다고 명시하는 것은 그대로 허용합니다. 코드에 의도가 드러나기 때문입니다. `findOne(User, {})`, `findOne(User, { where: {} })`, `exists(User)`는 예전처럼 첫 행을 읽거나 행 존재 여부를 답합니다.

목록 조회와 집계는 계속 undefined 필드를 건너뜁니다. `find`, `findBy`, `pluck`, `findAndCount`, `findWithPage`, `findWithCursor`, `stream`, `count`, `sum`, `avg`, `min`, `max`, 그리고 쿼리 빌더의 `where({ ... })` 오버로드는 undefined 필드를 버리고 전체 행을 반환합니다. 선택적 필터 관용구가 바로 이 동작입니다.

기본 키 조회는 엄격합니다. 그리고 위 검사를 거치지 않고 자체 메시지로 알립니다. 메시지는 `findByPK() received undefined as the primary key of "User".`입니다. `findByPK(User, undefined)`와 `findByPKs(User, [1, undefined])`는 에러를 던집니다. 복합 키라면 키 속성이 전부 있어야 합니다. `findByPK(Member, { tenantKey: "t1", userId: undefined })`는 `t1`의 아무 멤버나 매칭하지 않고 `userId`를 지목하며 실패합니다. 속성 이름과 컬럼 이름 중 어느 쪽으로 적어도 값이 있는 것으로 봅니다. 그래서 `where`처럼 `{ tenant_key: "t1", user_id: 1 }` 형태의 키 객체를 써도 됩니다. `findByPK(User, null)`은 바뀌지 않았고 여전히 `IS NULL`로 읽습니다.

연산자의 피연산자에는 undefined를 쓰지 못합니다. 피연산자는 명시적인 비교이므로 버릴 대상이 없기 때문입니다.

```typescript
await em.find(Post, { where: { score: { gt: undefined } } });
// InvalidQueryError: Operator "gt" on "score" received undefined.
```

`eq ne gt gte lt lte in notIn like notLike ilike between isNull not contains startsWith endsWith search`가 모두 대상입니다. `in`이나 `notIn` 목록, 최상위 배열(`{ id: [1, undefined] }`)에 들어간 `undefined` 원소와 경계가 빠진 `between`도 마찬가지입니다. 선택적인 연산자는 조건부로 붙이세요.

```typescript
await em.find(Post, {
  where: { score: { ...(min !== undefined && { gte: min }) } },
});
```

OR 안에서는 조건이 하나도 남지 않는 분기를 거부합니다. 빈 분기는 TRUE라서 OR로 묶으면 쿼리가 전체 행으로 넓어지기 때문입니다.

```typescript
await em.find(Post, { where: { OR: [{ id: undefined }, { id: 2 }] } });
// InvalidQueryError: The OR branch OR[0] resolves to no condition, so the OR
// would match every row.
```

OR로 묶이는 배열 형태(`where: [{ id: undefined }, { id: 2 }]`)도 마찬가지입니다. `AND` 안에서는 빈 분기가 항등원이므로 건너뛰고 나머지 조건은 그대로 적용합니다. `{ OR: undefined }`, `{ AND: undefined }`, `{ NOT: undefined }`는 다른 필드와 똑같이 없는 키로 봅니다. `{ OR: [] }`은 아무 조건도 만들지 않습니다.

::: warning 여러 필드가 있는 where에서는 undefined 값이 여전히 빠집니다
정의된 필드가 하나라도 있으면 undefined인 필드만 빠지고 쿼리는 실행됩니다. 그래서 권한 검사가 코드에 적힌 것보다 약해질 수 있습니다.

```typescript
// userId가 undefined면 그 조건이 사라집니다
const membership = await em.findOne(Membership, {
  where: { workspaceId, userId: maybeUndefined, role: "OWNER" },
});
// 실행: WHERE "workspaceId" = ? AND "role" = 'OWNER'
// 결과: 다른 멤버의 OWNER 행
```

ORM은 "이 필터는 일부러 뺀 것"인지 "값이 유실된 것"인지 구분하지 못합니다. 그래서 where를 만들기 전에 입력값을 검증하세요. NestJS의 `ValidationPipe`나 라우트 파라미터의 `ParseIntPipe`를 쓰거나 직접 확인합니다.

```typescript
if (userId === undefined) throw new UnauthorizedException();
```
:::

쿼리 빌더의 3인자 형태도 같은 이유로 undefined 값을 거부합니다. `qb.where("id", ">", maybeId)`는 예전에 2인자 `where("id", ">")`로 읽혀 컬럼을 `">"`라는 문자열과 비교했습니다. 이제는 `InvalidQueryError`를 던집니다. 선택적인 조건에는 `when()`을 쓰세요.

```typescript
qb.when(maybeId !== undefined, (b) => b.where("id", ">", maybeId));
```

예외는 두 가지입니다. `IS NULL` / `IS NOT NULL`은 값을 받지 않으므로 `where("status", "IS NULL", undefined)`는 그대로 연산자로 읽습니다. 그리고 두 번째 인자가 문자열이 아니면 연산자일 수 없으므로 `where("score", 2, undefined)`는 2인자 형태로 동작합니다. 인자 세 개를 항상 그대로 넘기는 래퍼를 위한 통로입니다. 그 밖의 문자열은 전부 거부합니다. 빌더가 연산자로 해석하지 않는 문자열도 마찬가지입니다. `where("title", "NOT BETWEEN", undefined)`가 그 예입니다. 값이 정의되어 있어도 이런 호출은 어차피 거부되기 때문입니다.

### NOT 연산자

`not`은 조건 하나를 부정합니다. 일반 값과 중첩 연산자 객체 모두에서 동작합니다.

```typescript
const users = await em.find(User, {
  where: {
    role: { not: "admin" },    // simple negation
  },
});
```

```sql
SELECT * FROM "user"
WHERE "role" != $1
-- parameters: ['admin']
```

```typescript
const users = await em.find(User, {
  where: {
    bio: { not: null },        // IS NOT NULL
  },
});
```

```sql
SELECT * FROM "user"
WHERE "bio" IS NOT NULL
```

```typescript
const users = await em.find(User, {
  where: {
    age: { not: { gt: 65 } },  // negate a nested filter
  },
});
```

```sql
SELECT * FROM "user"
WHERE NOT ("age" > $1)
-- parameters: [65]
```

### 논리 결합자: OR, AND, NOT

`where` 객체의 모든 필드는 기본적으로 AND로 결합됩니다. 하지만 OR 논리가 필요할 때가 있습니다. 관리자이거나 점수가 90 이상인 사용자를 찾는 경우가 그렇습니다.

**OR**

```typescript
const users = await em.find(User, {
  where: {
    OR: [
      { role: "admin" },
      { score: { gte: 90 } },
    ],
  },
});
```

```sql
SELECT * FROM "user"
WHERE ("role" = $1) OR ("score" >= $2)
-- parameters: ['admin', 90]
```

`OR` 배열의 각 요소는 완전한 where 객체입니다. 객체 안에서는 AND로 결합되고 객체끼리는 OR로 결합됩니다.

**AND (명시적)**

필드는 이미 AND로 결합되므로 명시적 `AND`가 필요한 경우는 드뭅니다. 같은 필드에 서로 다른 복잡한 조건을 AND로 결합할 때 유용합니다.

```typescript
const users = await em.find(User, {
  where: {
    status: "active",
    AND: [
      { age: { gte: 18 } },
      { age: { lte: 65 } },
    ],
  },
});
```

```sql
SELECT * FROM "user"
WHERE "status" = $1 AND ("age" >= $2) AND ("age" <= $3)
-- parameters: ['active', 18, 65]
```

**NOT (최상위 부정)**

`NOT`은 조건 그룹 전체를 부정합니다.

```typescript
const users = await em.find(User, {
  where: {
    status: "active",
    NOT: { role: "banned" },
  },
});
```

```sql
SELECT * FROM "user"
WHERE "status" = $1 AND NOT ("role" = $2)
-- parameters: ['active', 'banned']
```

**세 가지 모두 결합:**

```typescript
const users = await em.find(User, {
  where: {
    status: "active",
    NOT: { role: "banned" },
    OR: [
      { age: { gte: 18 } },
      { isVerified: true },
    ],
  },
});
```

```sql
SELECT * FROM "user"
WHERE "status" = $1 AND NOT ("role" = $2) AND (("age" >= $3) OR ("isVerified" = $4))
-- parameters: ['active', 'banned', 18, true]
```

### 배열 WHERE: OR 축약형

OR를 표현하는 방법이 하나 더 있습니다. 객체 하나 대신 where 객체의 배열을 넘기는 방법입니다.

```typescript
const users = await em.find(User, {
  where: [
    { name: "Alice", status: "active" },
    { age: { gt: 30 }, role: "admin" },
  ],
});
```

```sql
SELECT * FROM "user"
WHERE ("name" = $1 AND "status" = $2) OR ("age" > $3 AND "role" = $4)
-- parameters: ['Alice', 'active', 30, 'admin']
```

배열 요소 하나하나가 AND 그룹입니다. 그룹끼리는 OR로 결합됩니다. "그룹 1 또는 그룹 2에 매칭"으로 생각하면 됩니다.

기능은 `OR` 키를 쓰는 것과 같습니다. 다만 단순한 경우에는 배열 문법이 더 읽기 편할 수 있습니다.

### 관련 행으로 거르기: some, none, every, is, isNot

`where`에 관계 속성을 쓰면 관련 행을 기준으로 행을 거릅니다. 컬렉션 관계(`@OneToMany`, `@ManyToMany`)는 `some`, `none`, `every`를 받습니다. 단일 값 관계(`@ManyToOne`, `@OneToOne`)는 `is`, `isNot`을 받습니다. 각 필터는 관련 엔티티의 `where`를 받습니다. 여기에는 위의 연산자, `OR` / `AND` / `NOT`, OR를 뜻하는 배열, 그리고 그 엔티티의 관계 필터까지 모두 들어갑니다.

```typescript
// alice가 쓴 승인된 댓글이 하나라도 있는 글
await em.find(Post, {
  where: { comments: { some: { approved: true, author: { is: { name: "alice" } } } } },
});

// 댓글이 하나도 없는 글, 댓글이 모두 승인된 글
await em.find(Post, { where: { comments: { none: {} } } });
await em.find(Post, { where: { comments: { every: { approved: true } } } });

// "orm" 태그가 붙은 글, 작성자가 없는 글
await em.find(Post, { where: { tags: { some: { label: "orm" } } } });
await em.find(Post, { where: { author: { is: null } } });
```

| 필터 | 행이 걸리는 조건 |
|------|----------------|
| `some: w` | 관련 행 중 하나라도 `w`에 맞음(`some: {}`는 관련 행이 하나라도 있음) |
| `none: w` | `w`에 맞는 관련 행이 없음(`none: {}`는 관련 행이 하나도 없음) |
| `every: w` | `w`에 맞지 않는 관련 행이 없음. 관련 행이 없어도 참입니다. NULL 컬럼처럼 `w`를 판정하지 못하는 행은 맞지 않는 행으로 칩니다 |
| `is: w` | 관련 행이 있고 `w`에 맞음 |
| `is: null` | 관련 행이 없음 |
| `isNot: w` | `w`에 맞는 관련 행이 없음 (관련 행이 아예 없는 경우 포함) |
| `isNot: null` | 관련 행이 있음 |

필터는 각각 상관 `EXISTS`로 컴파일됩니다. 그래서 부모 행이 중복되지 않습니다.

```sql
-- where: { comments: { some: { approved: true } } }
SELECT ... FROM "post"
WHERE EXISTS (
  SELECT 1 FROM "comment" AS "__rf0"
  WHERE "__rf0"."post_id" = "post"."id" AND "__rf0"."deleted_at" IS NULL AND "__rf0"."approved" = $1
)
```

관련 행은 관계를 로드할 때와 같은 방식으로 읽습니다. 소프트 삭제된 행은 조회에 `withDeleted`를 넘기지 않으면 빠집니다. `tenant_column` 전략에서는 관련 엔티티마다 자기 테넌트 조건이 붙습니다. 그래서 소프트 삭제된 `author`는 `is: null`에서 "작성자 없음"으로 취급됩니다.

관계 필터는 모든 조회에서 동작합니다. `find()`, `findOne()`, `findAndCount()`, `findWithPage()`, `findWithCursor()`, `count()`, `exists()`, 집계 메서드, `explain()`, 그리고 [`relations`](./relations.md#관계-필터링-정렬-개수-제한)에서 관계마다 주는 `where`까지 포함됩니다. 필터의 컬럼은 쿼리를 실행하기 전에 관련 엔티티를 기준으로 검사합니다. ManyToOne에 `some`을 쓰거나 컬렉션에 `is`를 쓰는 것처럼 관계에 맞지 않는 필터는 거부합니다. `delete()`, `updateMany()` 같은 쓰기 조건에 관계 필터를 넣어도 거부합니다. 쓰기에서는 먼저 조회로 키를 구한 뒤 그 키로 거르세요.

### 타입 안전성

Stingerloom의 where 필터는 컴파일 타임에 타입 검사를 받습니다. TypeScript 컴파일러는 엔티티 필드마다 타입을 보고 유효한 연산자만 허용합니다.

```typescript
// ✓ OK: age는 number이고 gt는 number를 받음
where: { age: { gt: 18 } }

// ✗ 컴파일 에러: age는 number이고 "contains"는 string 전용
where: { age: { contains: "18" } }

// ✗ 컴파일 에러: gt는 number를 받는데 string을 넘김
where: { age: { gt: "eighteen" } }

// ✓ OK: name은 string이므로 startsWith 사용 가능
where: { name: { startsWith: "A" } }

// ✗ 컴파일 에러: "xyz"는 User의 유효한 속성이 아님
where: { xyz: "anything" }
```

그래서 많은 버그를 런타임이 아니라 컴파일 타임에 잡습니다. TypeScript를 지원하는 IDE에서는 필드 이름과 허용되는 연산자도 자동 완성됩니다.

### 하위 호환성

기존 코드가 이전 `where` 문법을 쓰고 있어도 고치지 않고 그대로 동작합니다.

```typescript
// 동등 비교: 변경 없음
em.find(User, { where: { name: "Alice" } })

// 배열 → IN: 변경 없음
em.find(User, { where: { id: [1, 2, 3] } })

// Raw Sql 객체: 변경 없음
em.find(User, { where: { age: Conditions.gt("`age`", 18) } })
```

연산자 객체 문법은 기능을 추가하기만 했습니다. 호환성을 깨는 변경은 없습니다.

---

## 전문 검색 (Full-Text Search)

### LIKE의 문제점

블로그 검색 기능을 만든다고 가정합니다. 가장 먼저 떠오르는 방법은 `LIKE '%typescript%'`로 "typescript"가 들어간 게시물을 찾는 것입니다. 이 방법은 동작하지만 근본적인 성능 문제가 있습니다. 앞에 와일드카드가 있는 `LIKE '%...'`는 인덱스를 쓰지 못합니다. 그래서 데이터베이스는 모든 행을 스캔하면서 텍스트 컬럼의 모든 문자를 읽고 패턴이 맞는지 확인해야 합니다. 게시물이 100,000개인 테이블이라면 검색 쿼리마다 행 100,000개를 읽는다는 뜻입니다.

전문 검색은 언어를 고려하는 특수한 인덱스를 만들어 이 문제를 해결합니다. 교과서 뒤의 색인과 비슷합니다. "TypeScript"를 찾으려고 모든 페이지를 읽지 않고 색인에서 찾아 바로 그 페이지로 갑니다. 데이터베이스도 같은 방식입니다. 텍스트를 검색용 토큰으로 전처리하고 바로 조회되는 인덱스 구조에 저장합니다. 전처리에는 어간 추출, 불용어 처리, 랭킹이 들어갑니다.

- **PostgreSQL**은 `tsvector`(인덱싱된 문서)와 `tsquery`(검색 쿼리)를 GIN 인덱스와 함께 씁니다.
- **MySQL**은 `FULLTEXT` 인덱스와 `MATCH ... AGAINST`를 씁니다.

### 1단계: 엔티티에 인덱스 선언

`@FullTextIndex` 데코레이터는 전문 검색 인덱스에 넣을 컬럼을 ORM에 알립니다. 엔티티 클래스의 `@Entity()` 앞에 붙입니다.

```typescript
import { Entity, Column, PrimaryGeneratedColumn } from "@stingerloom/orm";
import { FullTextIndex } from "@stingerloom/orm";

@FullTextIndex(["title", "content"], { language: "english" })
@Entity()
class Post {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "varchar", length: 200 })
  title!: string;

  @Column({ type: "text" })
  content!: string;
}
```

데코레이터는 인자 두 개를 받습니다.

| 파라미터 | 타입 | 설명 |
|----------|------|------|
| `columns` | `string[]` | 전문 검색 인덱스에 포함할 컬럼 이름 |
| `options.language` | `string` | PostgreSQL 텍스트 검색 설정 (기본값: `"english"`) |
| `options.name` | `string` | 커스텀 인덱스 이름 (기본값: `fts_{table}_{columns}`) |

`syncSchema`나 `migrate:generate`를 실행하면 다이얼렉트별 DDL이 생성됩니다.

**PostgreSQL**: `tsvector` 표현식에 GIN 인덱스를 생성합니다.

```sql
CREATE INDEX IF NOT EXISTS "fts_post_title_content"
  ON "post" USING gin (to_tsvector('english', "title" || ' ' || "content"))
```

**MySQL**: FULLTEXT 인덱스를 생성합니다.

```sql
CREATE FULLTEXT INDEX `fts_post_title_content` ON `post` (`title`, `content`)
```

**SQLite**: 전문 검색 인덱스를 지원하지 않습니다. 데코레이터는 무시됩니다.

### 2단계: `search` 연산자로 조회

인덱스가 생성되면 `where` 절에서 `search` 연산자를 씁니다. `search`는 `contains`나 `startsWith` 같은 문자열 전용 필터입니다.

```typescript
const results = await em.find(Post, {
  where: {
    title: { search: "typescript orm" },
  },
});
```

ORM은 데이터베이스 드라이버에 따라 다른 SQL을 생성합니다.

**PostgreSQL:**

```sql
SELECT * FROM "post"
WHERE to_tsvector('english', "title") @@ plainto_tsquery('english', $1)
-- parameters: ['typescript orm']
```

`@@` 연산자는 문서 벡터가 쿼리에 맞는지 확인합니다. `plainto_tsquery`는 검색 문자열을 개별 용어로 나누고 AND로 결합합니다. 그래서 `"typescript orm"`은 "typescript"와 "orm"을 모두 포함하는 게시물에 매칭됩니다. 순서는 상관없고 어간 추출이 적용됩니다.

**MySQL:**

```sql
SELECT * FROM `post`
WHERE MATCH(`title`) AGAINST(? IN BOOLEAN MODE)
-- parameters: ['typescript orm']
```

`BOOLEAN MODE`에서는 `+required -excluded "exact phrase"` 같은 연산자도 동작합니다. 기본적으로 용어는 선택 사항이고 결과는 관련성 순으로 랭킹됩니다.

### 다른 필터와 검색 결합

`search`도 where 연산자 가운데 하나입니다. 그래서 다른 필터와 자유롭게 결합할 수 있습니다.

```typescript
const results = await em.find(Post, {
  where: {
    title: { search: "typescript" },
    isPublished: true,
  },
  orderBy: { createdAt: "DESC" },
  take: 20,
});
```

```sql
-- PostgreSQL
SELECT * FROM "post"
WHERE to_tsvector('english', "title") @@ plainto_tsquery('english', $1)
  AND "isPublished" = $2
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 20
-- parameters: ['typescript', true]
```

### 다중 컬럼 인덱스

`@FullTextIndex(["title", "content"])`로 여러 컬럼을 지정하면 생성된 인덱스가 두 컬럼을 모두 포함합니다. PostgreSQL에서는 `to_tsvector` 표현식이 컬럼을 공백으로 이어 붙입니다. 그래서 검색이 title과 content를 함께 매칭합니다.

하지만 `where`의 `search` 연산자는 쿼리에서 컬럼 하나에만 적용됩니다. 결합된 인덱스로 검색하려면 `Conditions.fullTextSearch` 헬퍼를 직접 씁니다.

```typescript
import { Conditions } from "@stingerloom/orm";

const results = await em.find(Post, {
  where: {
    title: Conditions.fullTextSearch(
      '"title" || \' \' || "content"',
      "typescript orm",
      "postgres",
      "english",
    ),
  },
});
```

---

## 소프트 삭제된 행 포함하기

엔티티에 `@DeletedAt` 컬럼이 있으면 ORM이 모든 쿼리에 `WHERE "deletedAt" IS NULL` 필터를 자동으로 추가합니다. 그래서 "삭제된" 행은 기본적으로 보이지 않습니다. 데이터베이스에는 여전히 있지만 애플리케이션에서는 없는 것처럼 동작합니다.

```typescript
// 삭제되지 않은 게시물만 (ORM이 필터를 자동 추가)
const posts = await em.find(Post);
```

```sql
SELECT * FROM "post"
WHERE "deletedAt" IS NULL
```

관리자 패널이나 "휴지통" 화면처럼 소프트 삭제된 행도 포함해야 하면 `withDeleted: true`를 설정합니다.

```typescript
const allPosts = await em.find(Post, {
  withDeleted: true,
});
```

```sql
SELECT * FROM "post"
-- deletedAt 필터 없음
```

복구 화면이나 감사(audit) 뷰처럼 삭제된 행만 나열해야 하는 경우도 있습니다. 소프트 삭제된 행만 반환하려면 `onlyDeleted: true`를 씁니다.

```typescript
const trashedPosts = await em.find(Post, {
  onlyDeleted: true,
});
```

```sql
SELECT * FROM "post"
WHERE "deletedAt" IS NOT NULL
```

둘을 함께 설정하면 `onlyDeleted`가 `withDeleted`보다 우선합니다. 그리고 `onlyDeleted`는 `where` 조건과 AND로 결합되므로 다른 필터와 함께 써도 됩니다.

```typescript
// 특정 작성자의 삭제된 게시물만
const trashedByAlice = await em.find(Post, {
  where: { authorId: 42 },
  onlyDeleted: true,
});
```

`@DeletedAt` 컬럼이 없는 엔티티에서는 `onlyDeleted`가 아무 효과도 없습니다. 조건을 추가하지 않으므로 `withDeleted`와 같은 동작입니다.

`withDeleted`와 `onlyDeleted`는 `find()`, `findOne()`, `findBy()`, `findOneBy()`, `findOneOrFail()`, `findAndCount()`(개수 포함), `findWithCursor()`, `findWithPage()`, `stream()`, 그리고 집계 함수 `count()`, `sum()`, `avg()`, `min()`, `max()`, `exists()` 모두에서 동작합니다.

---

## 비관적 잠금 (Pessimistic Locking): lock

### 문제 상황

사용자 두 명이 재고가 1개 남은 상품을 동시에 구매한다고 가정합니다. 두 사람 모두 `stock = 1`을 읽고 1을 뺀 뒤 `stock = 0`을 저장합니다. 결국 쇼핑몰은 상품 하나를 두 사람에게 판 셈이 됩니다.

이런 문제를 **경쟁 상태**(race condition)라고 합니다. 데이터베이스 수준의 해결책은 **비관적 잠금**입니다. 비관적 잠금은 행을 읽을 때 데이터베이스에 그 행을 잠그라고 요청합니다. 그러면 작업이 끝날 때까지 다른 트랜잭션이 그 행을 읽거나 쓰지 못합니다.

### 사용법

```typescript
import { LockMode } from "@stingerloom/orm";

await em.transaction(async (txEm) => {
  const account = await txEm.findOne(Account, {
    where: { id: 1 },
    lock: LockMode.PESSIMISTIC_WRITE,
  });

  // This row is now locked — other transactions wait here
  account.balance -= 100;
  await txEm.save(Account, account);
  // Lock released when transaction commits
});
```

```sql
BEGIN;
SELECT * FROM "account" WHERE "id" = $1 FOR UPDATE;
-- parameters: [1]

-- ... other transactions trying to read this row will WAIT here ...

UPDATE "account" SET "balance" = $1 WHERE "id" = $2;
COMMIT;
-- Lock released
```

### 잠금 모드

| 모드 | 추가되는 SQL | 동작 |
|------|-------------|------|
| `PESSIMISTIC_WRITE` | `FOR UPDATE` | **배타적 잠금.** 커밋할 때까지 다른 트랜잭션은 이 행을 읽거나 쓰지 못합니다. 행을 수정할 계획일 때 씁니다. |
| `PESSIMISTIC_READ` | `FOR SHARE` (PostgreSQL) / `LOCK IN SHARE MODE` (MySQL) | **공유 잠금.** 다른 트랜잭션은 이 행을 읽을 수 있지만 쓰지는 못합니다. 다른 읽기를 막지 않으면서 일관된 읽기가 필요할 때 씁니다. |

::: warning
비관적 잠금은 트랜잭션 안에서만 동작합니다. 트랜잭션 밖에서는 쿼리마다 자체 auto-commit 미니 트랜잭션에서 실행됩니다. 그래서 잠금을 얻자마자 바로 해제되어 사실상 아무 효과가 없습니다.
:::

---

## GROUP BY와 HAVING

GROUP BY는 같은 값을 가진 행을 행 하나로 합칩니다. "상태별 주문 수"나 "카테고리별 총 매출" 같은 집계 쿼리의 기반입니다.

```typescript
import sql from "sql-template-tag";

const results = await em.find(Order, {
  select: ["status"],
  groupBy: ["status"],
  having: [sql`COUNT(*) > ${10}`],
});
```

```sql
SELECT "status" FROM "order"
GROUP BY "status"
HAVING COUNT(*) > $1
-- parameters: [10]
```

단계별로 보면 다음과 같습니다.

1. **GROUP BY "status"**: 모든 행을 `status` 값으로 묶습니다. 고유한 상태가 "pending", "shipped", "delivered" 세 개라면 그룹도 세 개가 됩니다.
2. **SELECT "status"**: 그룹마다 status 값을 반환합니다.
3. **HAVING COUNT(\*) > 10**: 행이 10개보다 많은 그룹만 남깁니다. WHERE는 그룹화 *전에* 필터링하고 HAVING은 그룹화 *후에* 필터링합니다.

`having`은 `sql-template-tag`의 `Sql` 객체 배열을 받습니다. 조건이 여러 개면 `AND`로 연결됩니다. 템플릿 태그를 쓰면 값이 파라미터로 바인딩되므로 SQL 인젝션 위험이 없습니다.

::: tip WHERE vs HAVING
- **WHERE**는 그룹화 *전에* 개별 행을 필터링합니다.
- **HAVING**은 그룹화 *후에* 그룹을 필터링합니다.

WHERE는 어떤 행이 그룹화 단계에 들어갈지 고르고 HAVING은 어떤 그룹이 결과로 나올지 고른다고 생각하면 됩니다.
:::

---

## 페이지네이션

테이블에 행이 수백만 개 있으면 한 번에 다 반환하지 못합니다. 페이지네이션은 데이터를 페이지 단위로 조회합니다. Stingerloom은 트레이드오프가 서로 다른 전략 네 가지를 제공합니다.

### 1. skip + take (오프셋 기반)

가장 단순한 방식입니다. `skip`은 처음 N개 행을 건너뛰고 `take`는 최대 N개 행을 반환합니다.

```typescript
const page2 = await em.find(Post, {
  orderBy: { createdAt: "DESC" },
  skip: 10,
  take: 10,
});
```

PostgreSQL:
```sql
SELECT * FROM "post"
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 10 OFFSET 10
```

MySQL:
```sql
SELECT * FROM `post`
ORDER BY `createdAt` DESC, `id` DESC
LIMIT 10, 10
```

1페이지는 `skip: 0, take: 10`이고 2페이지는 `skip: 10, take: 10`입니다. 공식은 `skip = (pageNumber - 1) * pageSize`입니다.

ORM은 `orderBy` 뒤에 기본 키를 추가합니다. 그래서 `createdAt`이 같은 행도 페이지 사이에서 순서가 바뀌지 않습니다([정렬 값이 같은 행](./pagination.md#정렬-값이-같은-행)).

`limit` 튜플 `[offset, count]`로도 같은 결과를 얻습니다.

```typescript
const page2 = await em.find(Post, {
  orderBy: { createdAt: "DESC" },
  limit: [10, 10],  // [offset, count]
});
```

::: warning 깊은 페이지 문제
오프셋 기반 페이지네이션은 페이지가 깊어질수록 느려집니다. `OFFSET 1000000`은 데이터베이스가 행 1,000,000개를 읽고 버린 뒤에야 원하는 10개를 반환한다는 뜻입니다. 큰 테이블에서 깊은 페이지가 필요하면 커서 기반 페이지네이션을 고려하세요.
:::

### 2. findAndCount()

데이터와 전체 개수가 둘 다 필요한 경우가 많습니다. UI에 "235개 중 11-20 표시" 같은 문구를 보여 줄 때가 그렇습니다.

```typescript
const [posts, total] = await em.findAndCount(Post, {
  orderBy: { createdAt: "DESC" },
  skip: 0,
  take: 10,
});

console.log(posts.length); // 10 (current page)
console.log(total);        // 235 (total matching rows)
```

내부에서는 같은 트랜잭션 안에서 쿼리 두 개를 실행합니다.

```sql
-- Query 1: fetch the page
SELECT * FROM "post"
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 10 OFFSET 0

-- Query 2: count all matching rows (no LIMIT/OFFSET)
SELECT COUNT(*) AS "result" FROM "post"
```

두 쿼리를 같은 트랜잭션에서 실행하므로 개수가 데이터와 일치합니다. 두 쿼리 사이에 행이 추가되거나 삭제되지 않습니다.

### 3. findWithPage()

`findAndCount()`는 숫자만 반환합니다. `findWithPage()`는 총 페이지 수, hasNext, hasPrevious 같은 페이지네이션 메타데이터 전체를 계산합니다. 이 결과는 REST API 응답에 바로 넘겨도 됩니다.

```typescript
const result = await em.findWithPage(Post, {
  page: 2,
  pageSize: 20,
  orderBy: { createdAt: "DESC" },
  where: { isPublished: true },
  relations: ["author"],
});
```

내부에서는 `page`와 `pageSize`를 `skip`과 `take`로 바꾼 뒤 `findAndCount()`를 호출합니다.

```sql
-- page=2, pageSize=20 → offset = (2-1) * 20 = 20

SELECT * FROM "post"
WHERE "isPublished" = $1
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 20 OFFSET 20

SELECT COUNT(*) AS "result" FROM "post"
WHERE "isPublished" = $1
```

결과 객체에는 필요한 값이 모두 들어 있습니다.

```typescript
result.data            // Post[] — entities for the current page
result.total           // 235 — total matching rows
result.page            // 2 — current page number (1-based)
result.pageSize        // 20 — items per page
result.totalPages      // 12 — Math.ceil(235 / 20)
result.hasNextPage     // true — page 3 exists
result.hasPreviousPage // true — page 1 exists
```

**반환 타입: `PagePaginationResult<T>`**

| 필드 | 타입 | 설명 |
|------|------|------|
| `data` | `T[]` | 현재 페이지의 엔티티 |
| `total` | `number` | 매칭하는 전체 엔티티 수 |
| `page` | `number` | 현재 페이지 번호 (1부터 시작) |
| `pageSize` | `number` | 페이지당 항목 수 |
| `totalPages` | `number` | `Math.ceil(total / pageSize)` |
| `hasNextPage` | `boolean` | 다음 페이지 존재 여부 |
| `hasPreviousPage` | `boolean` | 이전 페이지 존재 여부 |

`findWithPage()`는 `find()`와 같은 옵션을 모두 지원합니다. `where`, `select`, `relations`, `withDeleted`, `orderBy`, `groupBy`, `having`, `timeout`, `useMaster`가 그 옵션입니다.

`groupBy`를 쓰면 데이터의 각 행이 그룹입니다. 그래서 `findWithPage()`와 `findAndCount()`의 `total`은 원본 행 수가 아니라 `having`을 통과한 그룹 수를 셉니다.

### 4. findWithCursor() (커서 기반)

오프셋 페이지네이션의 근본적인 결함은 페이지가 깊어질수록 쿼리가 느려진다는 점입니다. `OFFSET 1000000`이면 데이터베이스는 행 백만 개를 스캔하고 건너뜁니다.

커서 기반 페이지네이션은 "이 행 다음부터" 조회하는 방식으로 이 문제를 해결합니다. 매번 처음부터 세지 않고 마지막으로 읽은 지점부터 시작합니다. 책에 꽂은 책갈피와 비슷합니다.

```typescript
// First page — no cursor yet
const page1 = await em.findWithCursor(Post, {
  take: 20,
  orderBy: "id",
  direction: "ASC",
});
```

```sql
SELECT * FROM "post"
ORDER BY "id" ASC
LIMIT 21
-- fetches 21 rows (20 + 1 extra to detect if more exist)
```

ORM은 행을 하나 더 조회해 다음 페이지가 있는지 확인합니다. 21행이 반환되면 데이터가 더 있고 20행 이하면 마지막 페이지입니다.

```typescript
console.log(page1.data);        // Post[] (up to 20 items)
console.log(page1.hasNextPage); // true
console.log(page1.nextCursor);  // "eyJ2IjoyMH0=" — opaque Base64 token
console.log(page1.count);       // 20
```

```typescript
// Next page — pass the cursor from the previous response
const page2 = await em.findWithCursor(Post, {
  take: 20,
  cursor: page1.nextCursor!,
  orderBy: "id",
  direction: "ASC",
});
```

```sql
SELECT * FROM "post"
WHERE "id" > $1
ORDER BY "id" ASC
LIMIT 21
-- parameters: [20]  (the decoded cursor value)
```

커서에는 마지막 행의 정렬 컬럼 값이 인코딩되어 있습니다. 커서를 다시 넘기면 ORM은 ASC일 때 `WHERE "id" > 20` 조건을 추가하고 DESC일 때 `WHERE "id" < 20` 조건을 추가합니다. 이 조건은 **인덱스 탐색**(index seek)이므로 O(log n)입니다. 그래서 1페이지든 10,000페이지든 똑같이 빠릅니다.

**반환 타입: `CursorPaginationResult<T>`**

| 필드 | 타입 | 설명 |
|------|------|------|
| `data` | `T[]` | 현재 페이지의 엔티티 |
| `hasNextPage` | `boolean` | 더 많은 데이터 존재 여부 |
| `nextCursor` | `string \| null` | 다음 페이지를 조회할 때 넘기는 불투명 토큰 |
| `count` | `number` | 현재 페이지의 엔티티 수 |

::: tip 페이지네이션 방식 선택
| 필요한 것 | 최선의 선택 |
|-----------|-------------|
| UI에 페이지 번호 (1, 2, 3...) | `findWithPage()` 또는 `findAndCount()` |
| "더 보기" / 무한 스크롤 | `findWithCursor()` |
| 전체 카운트 없이 단순 오프셋 | `skip` + `take` |
| 수천 페이지 / 깊은 페이지네이션 | `findWithCursor()` |
:::

---

## 스트리밍: stream()

위의 메서드는 모두 결과를 한 번에 메모리로 로드합니다. 게시물 20개짜리 페이지라면 괜찮습니다. 하지만 행이 백만 개인 테이블의 모든 행을 처리해야 한다면 어떨까요? CSV 내보내기, 데이터 마이그레이션, 전체 사용자에게 이메일 발송 같은 경우입니다.

행 백만 개를 한 번에 로드하면 메모리를 수 기가바이트 쓰고 프로세스가 죽을 수도 있습니다. `stream()`은 행을 작은 배치로 조회해 배치마다 처리하고 다음 배치를 조회하기 전에 버립니다.

```typescript
for await (const user of em.stream(User, { where: { isActive: true } })) {
  await sendEmail(user.email);
}
```

문법은 간단한 `for await`이지만 모든 사용자를 메모리에 로드하지 않습니다. 내부에서는 다음 일이 일어납니다.

```sql
-- Batch 1 (rows 0–999)
SELECT * FROM "user" WHERE "isActive" = $1 ORDER BY "id" ASC LIMIT 1000 OFFSET 0

-- Batch 2 (rows 1000–1999)
SELECT * FROM "user" WHERE "isActive" = $1 ORDER BY "id" ASC LIMIT 1000 OFFSET 1000

-- Batch 3 (rows 2000–2999)
SELECT * FROM "user" WHERE "isActive" = $1 ORDER BY "id" ASC LIMIT 1000 OFFSET 2000

-- ... continues until a batch returns fewer than 1000 rows
```

배치마다 행 1000개(기본값)를 로드합니다. 그리고 `for await` 루프로 행을 하나씩 yield한 뒤 다음 배치를 조회합니다. 그래서 어느 시점이든 메모리에는 배치 하나만 있습니다. 객체로는 최대 1000개입니다. 정렬 순서를 정하는 규칙과 반복문에서 수정하면 안 되는 컬럼은 [배치 SQL](./pagination.md#배치-sql)을 참고하세요.

### 배치 크기 설정

세 번째 파라미터는 내부 쿼리 하나가 조회할 행 수를 정합니다.

```typescript
// Fetch in batches of 500
for await (const post of em.stream(Post, { orderBy: { id: "ASC" } }, 500)) {
  await indexPost(post);
}
```

배치가 작으면 메모리를 적게 쓰지만 데이터베이스 라운드 트립이 늘어납니다. 배치가 크면 더 효율적이지만 메모리를 더 씁니다. 대부분의 경우 1000이 적당합니다.

### 지원하는 옵션

`stream()`은 `where`, `orderBy`, `relations`, `select`, `withDeleted` 같은 `FindOption` 속성을 모두 지원합니다.

```typescript
for await (const post of em.stream(Post, {
  select: ["id", "title"],
  relations: ["author"],
  where: { isPublished: true },
  orderBy: { createdAt: "DESC" },
}, 2000)) {
  console.log(`${post.title} by ${post.author.name}`);
}
```

직접 지정한 `limit`, `take`, `skip`은 스트림이 다루는 전체 **윈도**(window)를 정합니다. 배치는 그 윈도 안에서 나뉩니다. 우선순위 규칙은 `find()`와 같습니다.

```typescript
// 101~600번째 행만 스트리밍 (배치 크기 100)
for await (const post of em.stream(Post, {
  orderBy: { id: "ASC" },
  skip: 100,
  take: 500,
}, 100)) {
  await reindex(post);
}
```

### 진행 상황 추적

`count()`와 함께 쓰면 진행률을 표시할 수 있습니다.

```typescript
const total = await em.count(User, { isActive: true });
console.log(`Processing ${total} users...`);

let processed = 0;
for await (const user of em.stream(User, { where: { isActive: true } })) {
  await process(user);
  processed++;
  if (processed % 1000 === 0) {
    console.log(`${processed}/${total}`);
  }
}
```

### stream()과 find()의 선택 기준

| 시나리오 | 사용할 것 | 이유 |
|----------|-----------|------|
| 결과 페이지를 반환하는 API 엔드포인트 | `find()` + 페이지네이션 | 결과가 작고 직렬화하려면 메모리에 있어야 함 |
| 모든 행 처리 (ETL, 내보내기, 일괄 이메일) | `stream()` | 메모리 고갈 방지 |
| 대규모 데이터셋 집계 | `stream()` 또는 raw SQL | 앱 수준 집계는 stream, 최적 성능은 DB 수준 raw SQL |

::: tip
변경이 많은 큰 테이블에서 일관된 결과를 얻으려면 `REPEATABLE READ` 격리 수준의 트랜잭션으로 stream을 감싸세요. 그렇지 않으면 배치 사이에 행이 추가되거나 삭제될 수 있습니다. 그러면 어떤 행은 건너뛰고 어떤 행은 두 번 처리하게 됩니다.

```typescript
await em.transaction(async (txEm) => {
  for await (const user of txEm.stream(User)) {
    await processUser(user);
  }
}, { isolationLevel: "REPEATABLE READ" });
```
:::

---

## 집계 함수

개별 행이 아니라 요약 수치가 필요할 때가 있습니다. 사용자 수, 평균 주문 금액, 최고 점수 같은 값입니다. 이런 값을 계산하는 것이 **집계 함수**입니다. 행을 전부 조회해 JavaScript에서 계산하는 것보다 데이터베이스에서 처리하는 편이 훨씬 효율적입니다.

### count()

```typescript
const total = await em.count(User);
const admins = await em.count(User, { role: "admin" });
```

```sql
-- count all users
SELECT COUNT(*) AS "result" FROM "user"

-- count admins only
SELECT COUNT(*) AS "result" FROM "user"
WHERE "role" = $1
-- parameters: ['admin']
```

두 번째 파라미터는 선택 사항인 WHERE 조건 객체입니다. 문법은 `find()`의 `where`와 같습니다.

### sum(), avg(), min(), max()

```typescript
const totalRevenue = await em.sum(Order, "amount");
const avgAge = await em.avg(User, "age");
const youngest = await em.min(User, "age");
const oldest = await em.max(User, "age");
```

```sql
SELECT SUM("amount") AS "result" FROM "order"
SELECT AVG("age") AS "result" FROM "user"
SELECT MIN("age") AS "result" FROM "user"
SELECT MAX("age") AS "result" FROM "user"
```

두 번째 파라미터는 집계할 컬럼 이름입니다. 네 함수 모두 선택 사항인 세 번째 파라미터로 WHERE 조건을 받습니다.

```typescript
const activeAvgAge = await em.avg(User, "age", { isActive: true });
```

```sql
SELECT AVG("age") AS "result" FROM "user"
WHERE "isActive" = $1
-- parameters: [true]
```

### 여러 집계를 효율적으로 실행

집계 함수는 각각 별도 쿼리를 실행합니다. 집계가 여러 개 필요하면 `Promise.all`로 동시에 실행해 라운드 트립을 차례로 기다리지 않게 하세요.

```typescript
const [total, avgAge, minAge, maxAge] = await Promise.all([
  em.count(User),
  em.avg(User, "age"),
  em.min(User, "age"),
  em.max(User, "age"),
]);
```

쿼리 네 개를 데이터베이스에 동시에 보내므로 하나가 끝나기를 기다렸다가 다음을 시작하는 것보다 빠릅니다.

### 소프트 삭제된 행 처리

집계 함수 `count()`, `sum()`, `avg()`, `min()`, `max()`, `exists()`는 모두 마지막에 선택 파라미터 두 개를 받습니다. 이 파라미터는 `FindOption`의 소프트 삭제 플래그와 같습니다.

```typescript
// 삭제된 사용자만 셈(onlyDeleted가 withDeleted보다 우선)
const trashed = await em.count(User, undefined, false, true);

// 삭제된 주문의 매출 합계
const lostRevenue = await em.sum(Order, "amount", undefined, false, true);

// 특정 작성자의 삭제된 게시물이 존재하는지 확인
const hasTrashed = await em.exists(Post, { authorId: 42 }, false, true);
```

| 파라미터 | 타입 | 기본값 | 동작 |
|---------|------|--------|------|
| `withDeleted` | `boolean` | `false` | 살아 있는 행과 소프트 삭제된 행을 모두 집계에 포함 |
| `onlyDeleted` | `boolean` | `false` | 소프트 삭제된 행만 대상으로 제한(`@DeletedAt IS NOT NULL`). `withDeleted`보다 우선 |

`@DeletedAt` 컬럼이 없는 엔티티에서는 `onlyDeleted`가 아무 효과도 없습니다. `find()` 같은 읽기 API의 동작은 [소프트 삭제된 행 포함하기](#소프트-삭제된-행-포함하기)를 참고하세요.

---

## EXPLAIN: 쿼리 분석

쿼리가 느릴 때는 왜 느린지 알아야 합니다. 데이터베이스가 테이블 전체를 스캔하는지, 올바른 인덱스를 쓰는지 확인해야 합니다. `EXPLAIN` 명령은 쿼리를 실제로 실행하지 않고 실행 계획을 설명하라고 데이터베이스에 요청합니다.

```typescript
const plan = await em.explain(User, {
  where: { email: "alice@example.com" },
});

console.log(plan.type); // "ref" — using an index
console.log(plan.key);  // "idx_user_email"
console.log(plan.rows); // 1 — estimated rows examined
```

ORM은 `find()`와 똑같은 SQL을 만들고 앞에 `EXPLAIN`을 붙입니다.

MySQL:
```sql
EXPLAIN SELECT * FROM `user`
WHERE `email` = ?
```

PostgreSQL:
```sql
EXPLAIN (FORMAT JSON) SELECT * FROM "user"
WHERE "email" = $1
```

### 결과 읽는 방법

정확한 필드는 데이터베이스마다 다릅니다. 눈여겨볼 항목은 다음과 같습니다.

**MySQL:**
- `type: "ref"` 또는 `"const"` = 좋음 (인덱스 사용 중)
- `type: "ALL"` = 나쁨 (전체 테이블 스캔)
- `key` = 사용 중인 인덱스
- `rows` = 데이터베이스가 검사할 예상 행 수

**PostgreSQL:**
- `Index Scan` 또는 `Index Only Scan` = 좋음
- `Seq Scan` = 순차 스캔 (전체 테이블 스캔), 대규모 테이블에서 느릴 수 있음
- `cost` = 예상 상대 비용

### EXPLAIN 사용 시점

개발 중에 다음을 확인할 때 씁니다.
- WHERE 조건이 인덱스를 타는지 (전체 테이블 스캔이 아닌지)
- JOIN이 적절한 인덱스를 사용하는지
- 새 인덱스 추가가 실제로 실행 계획을 바꿨는지

`explain()`은 `find()`와 같은 `FindOption`을 받습니다. 그래서 프로덕션에서 실행할 쿼리의 실행 계획을 그대로 확인할 수 있습니다.

::: info
`explain()`은 MySQL, PostgreSQL, SQLite를 지원합니다. SQLite에서는 `EXPLAIN QUERY PLAN`을 실행합니다. 같은 옵션으로 `find()`가 실행하는 SQL 문을 그대로 계획합니다. 그래서 상속 계층이나 eager 관계가 더하는 JOIN과 UNION도 계획에 포함됩니다. 후속 쿼리로 로드하는 관계는 계획에 들어가지 않습니다.
:::

---

## 빠른 참조: FindOption 전체 속성

`find()`가 받는 옵션은 다음과 같습니다.

| 옵션 | 타입 | 설명 |
|------|------|------|
| `where` | `WhereClause<T>` | 필터 조건 (위의 WHERE 필터 참고) |
| `select` | `string[]` 또는 `{ [key]: true }` | 조회할 컬럼 (기본값: 전부) |
| `orderBy` | `{ [column]: "ASC" \| "DESC" }` | 정렬 순서 |
| `skip` | `number` | 건너뛸 행 수 (오프셋) |
| `take` | `number` | 최대 반환 행 수 (리밋) |
| `limit` | `[offset, count]` | skip/take의 대안 |
| `relations` | `string[]` | 관련 엔티티 로드: ManyToOne과 소유 측 OneToOne은 JOIN, OneToMany / ManyToMany / 역방향 OneToOne은 별도 쿼리 |
| `distinct` | `boolean` | SELECT DISTINCT |
| `groupBy` | `string[]` | GROUP BY 컬럼 |
| `having` | `Sql[]` | HAVING 조건 (groupBy 필수) |
| `withDeleted` | `boolean` | 소프트 삭제된 행 포함 (살아 있는 행 + 삭제된 행) |
| `onlyDeleted` | `boolean` | 소프트 삭제된 행만 반환. `withDeleted`보다 우선. `@DeletedAt`이 없으면 무시 |
| `lock` | `LockMode` | 비관적 잠금 (트랜잭션 필수) |
| `timeout` | `number` | 쿼리 타임아웃 (밀리초) |
| `useMaster` | `boolean` | 읽기 레플리카 사용 시 마스터에서 읽도록 강제 |
| `cache` | `boolean` \| `number` \| `{ ttl?, tag? }` | opt-in 쿼리 결과 캐시 ([쿼리 결과 캐시](./caching.md) 참고) |

---

## 다음 단계

- [CRUD 기본](./entity-manager.md): save, find, delete, 소프트 삭제
- [쓰기 & 트랜잭션](./entity-manager-writes.md): 배치 연산, upsert, 트랜잭션, raw SQL
- [고급 기능](./entity-manager-advanced.md): 이벤트, 구독자, 멀티테넌시, 플러그인, FindOption 레퍼런스
