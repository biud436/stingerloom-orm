# 4.0 업그레이드

4.0에서 바뀐 것은 크게 세 가지입니다. 첫째, 드라이버 에러를 그대로 던지던 곳에서 이제 코드가 있는 `OrmError`를 던집니다. 둘째, 스키마로 만들 수 없는 관계 선언은 `register()`에서 거부합니다. 셋째, 조회한 엔티티를 그대로 `save()`할 때와 쓰기 버퍼에서 데이터가 사라지던 경로를 막았습니다. 그리고 Prisma 스키마 임포터(importer)를 제거했습니다.

대부분의 애플리케이션은 버전을 올린 뒤 두 곳만 확인하면 됩니다. 하나는 드라이버 에러 코드를 읽는 에러 처리 코드입니다. 다른 하나는 기존 데이터베이스에서 처음 실행하는 `synchronize`입니다.

MySQL과 MariaDB 프로젝트는 `mysql2`도 3.23.1 이상으로 올려야 합니다. 자세한 내용은 [`mysql2` 최소 버전 3.23.1](#mysql2-최소-버전-3-23-1)에 있습니다.

```bash
pnpm add @stingerloom/orm@4
```

## 업그레이드 전 점검

아래 세 가지를 확인하면 손볼 곳이 거의 다 나옵니다.

1. 타입 검사를 실행합니다. 그리고 로깅을 켜고 테스트를 실행합니다. 4.0이 거부하는 선언이 있으면 `register()`가 그 이유를 담은 에러로 실패합니다. 나머지는 실행 중의 에러나 경고로 나타납니다.

   ```bash
   npx tsc --noEmit
   ```

2. 에러 처리 코드에서 드라이버 에러 코드와 4.0에서 합친 코드를 찾습니다. 찾을 문자열은 `"23505"`, `"23503"`, `1062`, `1452`, `"ER_DUP_ENTRY"`, `"SQLITE_CONSTRAINT`, `"ORM_QUERY_ERROR"`, `"ORM_VALIDATION_ERROR"`, `instanceof Exception`입니다. 각각 무엇으로 바뀌는지는 [에러](#에러)에 있습니다.

3. 기존 데이터베이스에 `synchronize`로 처음 부팅하기 전에 바뀔 내용을 확인합니다.

   ```typescript
   await em.register({ /* ... */, synchronize: "dry-run" });
   ```

   `"dry-run"`은 DDL을 실행하지 않고 로그로만 남깁니다. `double` 컬럼, 소유 측 `@OneToOne`의 조인 컬럼, MySQL과 MariaDB의 `ENUM` 값 목록에서 변경이 나올 수 있습니다. 자세한 내용은 [첫 synchronize가 적용하는 스키마 변경](#첫-synchronize가-적용하는-스키마-변경)에 있습니다.

## Prisma 스키마 임포터 제거

다음이 모두 사라졌습니다.

- `@stingerloom/orm/prisma-import` 서브패스와 `stingerloom-prisma-import` CLI
- 패키지 루트가 다시 내보내던 임포터의 클래스와 타입
- `OrmErrorCode.PRISMA_PARSE_ERROR`
- 선택적 peer 의존성 `@mrleebo/prisma-ast`

Prisma 스키마에서 엔티티를 생성하려면 스키마를 데이터베이스에 적용한 뒤 그 데이터베이스를 인트로스펙션합니다.

```bash
npx prisma db push
npx stingerloom introspect
```

임포터가 이미 생성한 엔티티 파일은 그대로 동작합니다. 그 파일은 패키지가 계속 내보내는 데코레이터와 타입만 가져다 쓰기 때문입니다.

## `@stingerloom/orm/mysql`에서 빠진 타입과 클래스

다음 세 타입은 MySQL 전용이 아닙니다.

- `IDatabaseType`: `type` 옵션의 타입
- `MysqlSchemaInterface`: 모든 드라이버의 `ISqlDriver.getSchemas()` 등이 반환하는 행의 타입
- `AnyEntity`: `entities` 옵션의 타입

세 타입은 `@stingerloom/orm/mysql`이 더 이상 내보내지 않습니다. 이 서브패스에서 가져오면 컴파일 에러가 발생합니다. 패키지 루트(`@stingerloom/orm`)에서 가져오세요.

```typescript
import { AnyEntity, IDatabaseType, MysqlSchemaInterface } from "@stingerloom/orm";
```

`MysqlConnection`은 어느 경로에서도 더 이상 내보내지 않습니다. 이 클래스는 커넥터가 풀에서 꺼낸 연결을 감싸는 내부 클래스입니다.

## `mysql2` 최소 버전 3.23.1

peer 의존성 `mysql2`의 버전 범위가 `^3.23.1`로 바뀌었습니다. Stingerloom 3.x의 범위는 `^3.0.0`이었습니다. 3.23.1보다 낮은 `mysql2`에는 공개된 보안 권고(security advisory)가 있습니다. 아래 권고가 다루는 코드는 모두 ORM이 연결마다 실행합니다.

- 3.9.8 미만: 결과 파싱 과정에 원격 코드 실행과 프로토타입 오염(prototype pollution) 취약점이 있습니다.
- 3.22.0 미만: 서버나 네트워크 경로에 있는 장비가 `mysql_clear_password` 인증 플러그인으로 전환하라고 요청하면 mysql2가 TLS 없이 비밀번호를 보냅니다([GHSA-3f6p-5ww8-9rcr](https://github.com/advisories/GHSA-3f6p-5ww8-9rcr)).

알려진 권고가 없는 첫 버전이 3.23.1입니다.

이보다 낮은 `mysql2`가 설치되어 있으면 npm은 `ERESOLVE` 에러로 설치를 거부합니다. pnpm은 peer 의존성이 맞지 않는다는 경고를 출력합니다. ORM을 올릴 때 드라이버도 함께 올립니다.

```bash
pnpm add @stingerloom/orm@4 mysql2@^3.23.1
```

위 명령은 3.x의 최신 릴리스를 설치합니다. mysql2 3.26부터는 TLS 없는 연결에서 MySQL 8 서버에 RSA 공개 키를 요청하지 않습니다. 이 키가 필요한 로그인은 실패합니다. 해결 방법은 [TLS 없는 MySQL 8 로그인](./configuration.md#tls-없는-mysql-8-로그인)에 있습니다.

PostgreSQL과 SQLite 프로젝트는 바꿀 것이 없습니다.

## 에러

### `OrmError`가 된 제약 조건 위반

중복 키는 `UniqueConstraintViolationError`로 실패합니다. 코드는 `ORM_UNIQUE_VIOLATION`입니다. 외래 키 위반은 `ForeignKeyViolationError`로 실패하고 코드는 `ORM_FK_VIOLATION`입니다. 모든 데이터베이스와 모든 쓰기 경로에서 같습니다. raw `em.query()`와 COMMIT 시점에 검사하는 지연(deferred) 제약 조건도 마찬가지입니다.

드라이버 에러는 `cause`에 들어 있습니다. 그래서 드라이버 코드를 확인하던 코드는 `e.cause`에서 같은 값을 찾으면 됩니다.

```typescript
// 3.x
if (e.code === "23505" || e.errno === 1062) { /* 중복 */ }

// 4.0
if (e instanceof UniqueConstraintViolationError) { /* 중복 */ }
// 드라이버 코드를 계속 쓰려면
if ((e.cause as { code?: string })?.code === "23505") { /* 중복 */ }
```

두 에러에는 데이터베이스가 알려 주는 `constraint`와 `table`도 담깁니다. 고유 키 위반에는 `columns`도 담깁니다. NOT NULL 위반과 CHECK 위반은 예전처럼 드라이버 에러로 전달됩니다.

### `OrmError`가 된 연결 에러

`DatabaseConnectionFailedError`와 `NotSupportedDatabaseTypeError`는 `Exception`을 상속했습니다. 그래서 `e instanceof OrmError`가 false였고 `code`도 없었습니다. 이제 두 클래스는 `OrmError`이고 코드는 각각 `ORM_CONNECTION_FAILED`와 `ORM_UNSUPPORTED_DATABASE`입니다. 반면 `e instanceof Exception`은 false입니다.

`register()` 전에 실행한 쿼리의 에러도 바뀌었습니다. 예전에는 `DatabaseNotConnectedError`를 `DatabaseConnectionFailedError`로 감싸서 던졌습니다. 이제는 감싸지 않고 그대로 던집니다. 코드는 `ORM_NOT_CONNECTED`입니다.

드라이버 서브패스의 에러도 `OrmError`가 됐습니다. 대상은 `PoolNotFound`, `ConnectionNotFound`, `MySqlConnectionError`, `PostgresConnectionError`, `SqliteConnectionError`입니다. 연결하기 전이나 풀을 닫은 뒤에 커넥터를 사용하면 이 에러를 던집니다. 코드는 `ORM_NOT_CONNECTED`입니다. 클래스 이름과 메시지, 가져오는 경로는 그대로입니다.

`register()`는 이제 연결 하나를 직접 엽니다. 서버가 꺼져 있거나 비밀번호가 틀렸거나 데이터베이스가 없으면 `ORM_CONNECTION_FAILED`를 던집니다. `retry`를 설정했으면 먼저 재시도합니다. 에러의 `cause`에는 드라이버 에러가 들어 있습니다. 3.x에서는 `register()`가 성공했고 첫 쿼리가 대신 실패했습니다.

### 에러 코드 통합

같은 종류의 에러가 코드 두 개로 나뉘어 있던 것을 하나로 합쳤습니다.

| 3.x 코드 | 4.0 코드 | 해당하는 에러 |
| --- | --- | --- |
| `ORM_QUERY_ERROR` | `ORM_INVALID_QUERY` | 선언한 컬럼이 없는 `em.query(shape)` 결과, 실패한 `getRawMany()` 변환, 잘못된 ORDER BY 방향, 다시 조회할 수 없는 쓰기 결과 |
| `ORM_VALIDATION_ERROR` | `ORM_SCHEMA_ERROR` | ORM이 렌더링하지 못하는 `@ComputedColumn` 빌더, 잘못된 `@FullTextIndex` 언어, enum 값이나 다른 DDL 리터럴의 null 바이트 |
| `ORM_VALIDATION_FAILED` | `ORM_INVALID_CONFIG` | `master`나 `slaves`가 없는 `replication` 옵션 |

이제 `ORM_VALIDATION_FAILED`는 `ValidationError`에서만 나옵니다. `OrmErrorCode.QUERY_ERROR`와 `OrmErrorCode.VALIDATION_ERROR`는 deprecated 별칭으로 남아 있고 값은 새 코드와 같습니다. 그래서 enum 멤버와 비교하는 코드는 계속 동작합니다. 하지만 옛 문자열과 비교하는 코드는 동작하지 않습니다.

표현식 헬퍼, 쓰기 버퍼, 그 밖의 공개 헬퍼에서 코드가 없는 일반 `Error`를 던지던 곳이 60곳쯤 있었습니다. 이제 모두 코드가 있는 `OrmError`를 던집니다.

### 트랜잭션 중 연결 유실

| 상황 | 3.x | 4.0 |
| --- | --- | --- |
| 트랜잭션 실행 중에 서버가 연결을 닫음 | `ORM_TRANSACTION_ROLLBACK_FAILED` | `ORM_CONNECTION_LOST`. 커밋된 것이 없으므로 다시 실행하면 됩니다 |
| COMMIT을 보낼 때 이미 연결이 끊겨 있음 | 드라이버 에러 | `ORM_CONNECTION_LOST`. 위와 같습니다 |
| COMMIT을 보낸 뒤 응답을 받기 전에 연결이 끊김 | 드라이버 에러 | `ORM_TRANSACTION_OUTCOME_UNKNOWN`. 서버가 커밋했을 수도 있으므로 확인한 뒤 다시 실행합니다 |

두 코드 모두 `cause`에는 트랜잭션을 실패시킨 에러가 들어 있습니다. `@Transactional` 메서드도 ROLLBACK이 실패하면 같은 코드로 보고합니다. 예전에는 ROLLBACK의 에러를 대신 던졌습니다. 자세한 내용은 [에러](./api-reference.md#에러)와 [문제 해결](./troubleshooting.md#orm-transaction-outcome-unknown으로-실패한-트랜잭션)에 있습니다.

### 트랜잭션 안에서 잡은 에러

3.x에서는 콜백이 에러를 잡으면 커밋할 수 없게 된 트랜잭션도 성공한 것처럼 끝났습니다. 이제 이런 트랜잭션은 `ORM_TRANSACTION_ROLLED_BACK`으로 실패합니다.

| 콜백이 잡은 에러 | 3.x | 4.0 |
| --- | --- | --- |
| PostgreSQL에서 SQL 문 실행 중에 발생한 모든 에러 | `em.transaction()`은 성공했지만 저장된 내용이 없었습니다 | COMMIT이 실패합니다 |
| MySQL과 MariaDB의 데드락 | 그 뒤의 SQL 문이 하나씩 따로 커밋됐습니다 | 다음 SQL 문이나 COMMIT이 실패합니다 |

`em.transaction()`이나 `@Transactional` 메서드 안에서 SQL 문을 실행하는 호출을 `try`/`catch`로 감싼 코드를 찾아보세요. 에러를 잡은 뒤에도 트랜잭션을 계속하려면 그 호출을 `NESTED` 트랜잭션으로 실행하세요([트랜잭션 안에서 잡은 에러](./transactions.md#트랜잭션-안에서-잡은-에러)).

## 첫 synchronize가 적용하는 스키마 변경

### 부동소수점 컬럼이 된 `double`

`type: "double"`는 MySQL과 MariaDB에서 `DECIMAL(10, 2)`를 생성했습니다. PostgreSQL에서는 `NUMERIC(10, 2)`를 생성했습니다. 그래서 MySQL, MariaDB, PostgreSQL에서는 값이 소수점 둘째 자리로 반올림됐고 문자열로 조회됐습니다. 반면 SQLite는 `REAL`로 저장했습니다. 이제 `double`는 모든 데이터베이스에서 부동소수점 컬럼입니다. MySQL과 MariaDB는 `DOUBLE`, PostgreSQL은 `DOUBLE PRECISION`, SQLite는 `REAL`을 생성하고 값은 `number`로 조회됩니다.

그래서 `double`로 선언한 기존 컬럼은 엔티티와 다른 것으로 판정됩니다. `synchronize: true`는 이 컬럼을 변환합니다. 이 변환은 좁히는 ALTER로 취급하므로 `failOnDestructiveChange: true`이면 거부합니다. 정확한 값을 저장하는 지금의 컬럼을 유지하려면 현재 모양대로 선언합니다.

```typescript
@Column({ type: "decimal", precision: 10, scale: 2 })
price!: number;
```

`double` 컬럼에 `precision`이나 `scale`을 지정하면 `register()`와 `migrate:generate`가 `ORM_INVALID_CONFIG`로 실패합니다.

### 고유 인덱스가 생기는 소유 측 `@OneToOne`

소유 측 `@OneToOne`의 조인 컬럼은 평범한 외래 키였습니다. 그래서 소유 측의 두 행이 같은 행을 가리킬 수 있었습니다. 이때 역방향 측에는 마지막에 조회한 행이 들어갔습니다. 이제 `synchronize`와 생성한 마이그레이션은 이 컬럼에 `uq_<table>_<column>` 인덱스를 생성합니다. 같은 행을 가리키는 두 번째 행을 저장하면 `ORM_UNIQUE_VIOLATION`으로 실패합니다. NULL인 조인 컬럼은 중복으로 세지 않습니다.

`synchronize`는 기존 테이블에도 인덱스를 추가합니다. 하지만 이미 여러 행이 같은 관련 행을 가리키고 있으면 인덱스를 생성할 수 없습니다. 이 경우 기본값인 `continueOnError`에서는 에러를 로그로 남깁니다. `continueOnError`를 끄면 부팅을 멈춥니다. 먼저 중복을 정리하세요. 인덱스를 생성하지 않으려면 `@OneToOne`에 `unique: false`를 지정합니다.

```typescript
@OneToOne(() => Profile, { unique: false })
```

### 동기화되는 MySQL과 MariaDB의 `ENUM` 값 목록

예전에는 스키마 diff가 타입 이름만 비교했습니다. 그래서 `enumValues`에 값을 추가하거나 제거하거나 순서를 바꿔도 컬럼에 반영되지 않았습니다. 이제 `synchronize: true`는 `MODIFY COLUMN`으로 새 목록을 적용합니다. `"safe"`는 다른 ALTER처럼 이 변경을 건너뜁니다. 값을 제거하는 변경은 `failOnDestructiveChange`에서 좁히는 ALTER로 취급합니다. `migrate:generate`도 같은 변경을 마이그레이션에 씁니다.

### `JOINED` 계층의 복합 기본 키

자식 테이블의 외래 키는 이제 복합 기본 키의 첫 번째 컬럼뿐 아니라 모든 컬럼을 참조합니다. PostgreSQL과 MariaDB에서는 이전 버전이 자식 행을 잘못된 키로 저장했습니다. 이런 행은 새 버전을 처음 실행하기 전에 고쳐야 합니다. 방법은 [업그레이드 시 복합 기본 키](./inheritance-tpt.md#_2-엔티티-정의)에 있습니다.

### `JOINED` 루트와 서브클래스에 모두 있는 조인 컬럼

루트가 선언한 관계의 조인 컬럼을 서브클래스에서만 `@Column`으로 선언했다면 이 항목을 확인하세요. 예를 들어 `Animal`에 관계 `owner`가 있고 `Dog`에 `@Column({ name: "owner_id" }) ownerId`가 있는 계층입니다. 이전 버전은 두 테이블에 모두 `owner_id`를 생성했습니다. `save()`는 `ownerId`를 `Dog`의 테이블에 저장했지만 `find()`는 `Animal`의 테이블에서 값을 조회했습니다. 이제 `owner_id`는 `Animal`의 테이블에만 있습니다. 모든 조회와 쓰기가 이 컬럼을 사용합니다.

새 버전으로 행을 저장하기 전에 서브클래스 테이블에만 있는 외래 키 값을 루트 테이블로 복사하세요. 아래 SQL 문은 세 데이터베이스에서 모두 실행됩니다. `dog.owner_id`에는 외래 키 제약 조건이 없어서 이미 삭제된 `owner` 행을 가리키는 값이 남아 있을 수 있습니다. 이 SQL 문은 그런 값을 복사하지 않습니다.

```sql
UPDATE animal
SET owner_id = (SELECT dog.owner_id FROM dog WHERE dog.id = animal.id)
WHERE owner_id IS NULL
  AND id IN (SELECT id FROM dog WHERE owner_id IN (SELECT id FROM owner));
```

두 테이블의 외래 키 값이 서로 일치하지 않는 행도 있을 수 있습니다. 아래 SQL 문으로 이런 행을 찾아 어느 값이 맞는지 확인하세요.

```sql
SELECT animal.id, animal.owner_id, dog.owner_id AS dog_owner_id
FROM animal JOIN dog ON dog.id = animal.id
WHERE animal.owner_id <> dog.owner_id;
```

`animal.owner_id`에는 값이 있고 `dog.owner_id`는 NULL인 행은 이 결과에 나오지 않습니다. `ownerId`를 `null`로 저장한 행일 수도 있고 `owner`로만 저장한 행일 수도 있습니다. 테이블에 있는 값만으로는 두 경우를 구분할 수 없습니다. 이런 행은 `animal.owner_id`의 값을 그대로 유지합니다.

그다음 `Dog`의 테이블에서 `owner_id`를 삭제하세요. `synchronize`는 어떤 모드에서도 이 컬럼을 삭제하지 않고 로그도 남기지 않습니다. 이 컬럼이 `NOT NULL`이고 기본값도 없으면 컬럼을 삭제하기 전까지 새 `Dog`를 저장할 때 에러가 발생합니다. `migrate:generate`는 `DROP COLUMN`을 주석 처리해서 작성합니다. 외래 키 값을 복사한 뒤에 주석을 해제하세요.

`Dog`에도 `owner_id`를 조인 컬럼으로 사용하는 관계를 선언했다면 `Dog`의 테이블에 이 컬럼의 외래 키 제약 조건이 있습니다. MySQL과 MariaDB에서는 이 제약 조건을 먼저 삭제해야 합니다. SQLite에서는 제약 조건만 삭제할 수 없으므로 테이블을 다시 생성해야 합니다. 새 버전은 이런 관계의 외래 키 제약 조건을 `Dog`의 테이블에 생성하지 않습니다. `@OneToOne`의 고유 인덱스도 생성하지 않습니다.

- `ownerId`의 `type`, `nullable`, `default`는 더 이상 `owner_id` 컬럼에 적용되지 않습니다. 컬럼의 타입과 NULL 허용 여부는 `owner`의 `@RelationColumn`으로 지정합니다.
- `ownerId`에 지정한 `@Index()`는 이제 `Animal`의 테이블에 생성됩니다.
- `Dog`에 선언한 `@UniqueIndex`와 `@Index([...])`에는 `ownerId`를 더 이상 쓸 수 없습니다. `Animal`의 컬럼만 사용하는 인덱스는 `Animal`에 선언합니다. 두 테이블의 컬럼을 함께 묶는 인덱스는 생성할 수 없습니다. 이전 컬럼을 삭제하기 전까지는 기존 고유 인덱스가 남아 있습니다. 하지만 새로 저장하는 행의 고유성은 검사하지 않습니다.

## 새로 에러를 던지는 경우

아래는 모두 경고 없이 틀린 결과를 냈거나 원인과 먼 곳에서 실패하던 경우입니다.

| 작성한 코드 | 3.x | 4.0 |
| --- | --- | --- |
| `@ManyToOne`이나 소유 측 `@OneToOne`에 새 인스턴스를 넣고 버퍼에 persist하지도 저장하지도 않은 채 `WriteBuffer.flush()` | 외래 키를 NULL로 저장 | `InvalidQueryError`와 롤백. 큐는 유지되므로 관련 인스턴스를 persist하고 다시 flush하면 됩니다 |
| `@OneToOne`에 대상의 기본 키가 아닌 컬럼을 가리키는 `@RelationColumn({ referencedColumn })` | 무시하고 기본 키를 사용 | `register()`에서 `ORM_SCHEMA_ERROR`. `referencedColumn`을 지정한 `@ManyToOne`과 조인 컬럼의 `@UniqueIndex`를 대신 씁니다 |
| 대상에 없는 컬럼을 가리키는 `@ManyToOne`의 `references`나 `referencedColumn` | 그 이름을 제약 조건에 그대로 씀 | `register()`에서 `ORM_SCHEMA_ERROR`. 속성 이름은 컬럼 이름으로 바꿔 해석합니다 |
| 복합 기본 키 엔티티를 가리키면서 `referencedColumn`이 없는 `@ManyToOne`이나 소유 측 `@OneToOne` | 첫 번째 키 컬럼을 가리키는 외래 키를 생성한 뒤 모든 쓰기가 `foreign key mismatch`로 실패 | `register()`에서 `ORM_SCHEMA_ERROR` |
| 같은 `joinTable.name`에 다른 컬럼을 선언한 `@ManyToMany` 두 개 | 두 번째 관계가 첫 번째 관계의 테이블을 사용 | `register()`에서 두 관계를 함께 알리는 `ORM_SCHEMA_ERROR` |
| `SINGLE_TABLE` 루트의 서브클래스에 루트와 다른 테이블 이름을 준 `@Entity({ name })` | 모든 읽기와 쓰기가 "no such table"로 실패 | 선언 시점에 `ORM_SCHEMA_ERROR` |
| `createQueryBuilder().where(5)`, `.where(new Date())`, `.where(undefined)`, `createUpdateBuilder().where()`에 넘긴 문자열 | 모든 행을 조회하거나 아무 행도 조회하지 않거나 아무것도 갱신하지 않음 | 메서드 이름을 알리는 `InvalidQueryError` |
| `upsert()`, `insertIgnore()`, `batchUpsert()`, `createInsertBuilder().onConflict()`의 충돌 컬럼으로 지정한 존재하지 않는 이름 | 드라이버의 unknown column 에러. MySQL에서는 아무 반응 없음 | 가장 가까운 이름을 알리는 `InvalidQueryError`. 속성 키와 외래 키 섀도 속성은 컬럼 이름으로 바꿉니다 |
| `*/`가 든 텍스트를 넘긴 `SelectQueryBuilder.hint()` | 주석이 끝나고 나머지가 SQL로 실행됨 | `InvalidQueryError` |
| MySQL과 MariaDB에서 서버가 값을 바꾸거나 행을 버리는 `insertIgnore()`, `createInsertBuilder().doNothing()`, `attachRelation()`. NOT NULL 컬럼의 NULL, 너무 긴 값, 외래 키 위반이 이런 경우입니다 | 바뀐 값을 저장하거나 행을 버리고 `affected: 0`을 반환 | 외래 키 위반은 `ForeignKeyViolationError`. 그 밖에는 `ORM_INVALID_QUERY`이고 `cause`에 서버의 `errno`와 `sqlMessage`가 들어 있습니다. 중복 키는 예전처럼 건너뜁니다 |
| `timezone: "local"`, MySQL과 MariaDB에서 `"Asia/Seoul"` 같은 타임존 이름을 준 `timezone` | 알 수 없는 옵션이라고 경고하고 무시 | `register()`에서 `INVALID_CONFIG`. 옵션을 지정하지 않거나 `"+09:00"` 같은 오프셋을 씁니다 |
| SQLite에서 트랜잭션 안의 `REQUIRES_NEW` | 바깥 트랜잭션을 롤백하고 나머지 작업을 SQL 문 하나씩 커밋 | BEGIN 전에 `ORM_UNSUPPORTED_OPERATION`. 바깥 트랜잭션은 그대로입니다 |

## 결과가 달라지는 경우

### 엔티티에서 빠지는 로드하지 않은 단일 값 관계

`relations`를 지정한 조회는 조인한 엔티티의 나머지 `@ManyToOne`과 소유 측 `@OneToOne`을 `null`로 채웠습니다. 이 `null`은 관련 행이 없다는 뜻이었습니다. 그래서 조회한 엔티티를 그대로 저장하면 외래 키가 NULL로 바뀌었습니다. 예를 들어 `find(Comment, { relations: ["post"] })`로 조회하고 고친 뒤 `save()`하면 `author_id`가 NULL이 됐습니다. 이제 로드하지 않은 관계는 엔티티에 넣지 않으므로 `undefined`입니다. `relations` 없는 조회는 원래 이렇게 동작했습니다. 로드했지만 관련 행이 없는 관계는 예전처럼 `null`입니다.

로드하지 않은 관계를 `=== null`로 검사하던 코드는 `== null`로 바꾸거나 그 관계를 로드해야 합니다.

### 차례로 대기하는 SQLite 트랜잭션

SQLite는 연결이 하나뿐입니다. 예전에는 겹친 트랜잭션들이 이 연결에서 뒤섞여 실행됐습니다. 그래서 동시에 실행한 `save()` 두 개가 모두 실패를 보고했는데 일부 행은 테이블에 남는 일이 있었습니다. 이제 ORM이 여는 트랜잭션은 열려 있는 트랜잭션이 끝날 때까지 기다립니다. 트랜잭션 밖의 읽기와 쓰기도 마찬가지로 기다립니다. 기다리던 작업은 `pool.acquireTimeoutMs`가 지나면 `ORM_CONNECTION_FAILED`로 실패합니다. 기본값은 30초입니다.

트랜잭션 안에서 트랜잭션 밖의 작업을 await하면 그 작업이 기다리는 연결을 트랜잭션이 쥐고 있게 됩니다. 그러면 양쪽이 제한 시간까지 기다립니다. 다른 요청이 만든 promise를 await하는 경우가 그런 예입니다. 트랜잭션 밖의 작업은 트랜잭션 콜백 안으로 옮기거나 트랜잭션이 끝난 뒤에 실행하세요. 자세한 내용은 [SQLite의 트랜잭션](./transactions.md#transactions-on-sqlite)에 있습니다.

### 소프트 삭제된 행을 읽지 않는 `em.pipe()`

예전의 raw 파이프라인은 소프트 삭제된 행까지 모든 행을 읽었습니다. 그리고 `withDeleted`를 거부했습니다. 이제는 `find()`처럼 `@DeletedAt` 컬럼에 값이 있는 행을 읽지 않습니다. 모든 배치와 `count()`에 같은 규칙이 적용됩니다. 전체 내보내기나 하드 삭제 작업처럼 모든 행을 읽어야 하는 파이프라인에는 새 옵션을 넘기세요.

```typescript
em.pipe(User, { withDeleted: true });
```

`@DeletedAt`이 없는 엔티티에서는 예전과 같은 행을 읽습니다. 자세한 내용은 [소프트 삭제된 행](./raw-pipeline.md#소프트-삭제된-행)에 있습니다.

### 페이지 조회의 기본 키 정렬

`skip`이나 `take`, `limit` 튜플을 지정한 `find()`와 `findAndCount()`, 그리고 `findWithPage()`와 쿼리 빌더의 `paginate()`는 `orderBy` 뒤에 기본 키를 추가합니다. `orderBy`가 없으면 기본 키로 정렬합니다. 3.x에서는 정렬 값이 같은 행의 순서가 페이지마다 달라질 수 있었습니다. 그래서 어떤 행은 어느 페이지에도 나오지 않고 어떤 행은 두 페이지에 나왔습니다.

- 이런 조회의 SQL이 바뀝니다. SQL을 비교하는 테스트가 있으면 고치세요.
- 정렬 값이 같은 행은 기본 키 순서로 반환합니다. 방향은 `orderBy`의 마지막 컬럼을 따릅니다. 다른 순서가 필요하면 `orderBy`에 지정하세요.
- `orderBy` 없이 `take`만 지정한 조회도 기본 키로 정렬합니다. 조건에 맞는 행이면 어느 행이든 괜찮을 때는 `limit`에 숫자 하나를 지정하세요. 이때는 정렬을 추가하지 않습니다.

정렬하는 컬럼의 인덱스는 이런 조회에도 그대로 쓰입니다. 자세한 내용은 [정렬 값이 같은 행](./pagination.md#정렬-값이-같은-행)에 있습니다.

### 그 밖의 변경

- `explain()`은 자체 SQL 문 대신 `find()`가 실행하는 SQL 문의 계획을 보여 줍니다. 조인과 상속도 반영합니다.
- `batchUpsert()`에서 행마다 지정한 컬럼이 다르면 `upsert()`와 같은 방식으로 씁니다. 그래서 행에서 생략한 컬럼을 더 이상 NULL로 덮어쓰지 않습니다.
- 여러 행을 삽입하는 INSERT에서 어떤 행만 생략한 컬럼에는 NULL 대신 컬럼의 기본값이 들어갑니다.
- 키를 직접 지정하는 엔티티나 복합 기본 키 엔티티를 `save()`하면 ORM은 행이 있으면 갱신하고 없으면 삽입합니다. 예전에는 키를 생성하는 방식에 따라 갱신과 삽입을 골랐습니다.
- `@UniqueIndex`, `@Index`, 충돌 대상에 관계의 속성 이름을 쓰면 그 관계의 조인 컬럼으로 해석합니다.
- `insertMany()`와 `upsert()`처럼 행 객체를 받는 쓰기 메서드가 외래 키를 정하는 기준이 `save()`와 같아졌습니다. 한 행에 관계와 외래 키 속성을 모두 지정하면 관계로 지정한 행의 키를 저장합니다. 3.x에서 이 메서드들은 외래 키 속성의 값을 저장했습니다. 자세한 내용은 [@RelationColumn 데코레이터](./relations.md#relationcolumn-데코레이터)에 있습니다.
- MySQL과 MariaDB에서 다른 고유 키가 충돌을 판정할 수 있으면 `upsert()`, `batchUpsert()`, `insertIgnore()`가 엔티티마다 한 번 경고를 남깁니다.
- `save()`와 일괄 쓰기 메서드, 캐스케이드, 쓰기 버퍼는 `@Inheritance` 서브클래스의 객체를 실제 클래스로 저장합니다. 루트 엔티티를 지정해도 같습니다. 다만 일괄 쓰기 메서드는 `JOINED` 서브클래스의 객체를 거부합니다. 자세한 내용은 [루트로 서브클래스 저장하기](./inheritance-mapping.md#루트로-서브클래스-저장하기)에 있습니다.
- 쓰기 버퍼는 `@ManyToOne`과 소유 측 `@OneToOne`의 외래 키 값을 저장합니다. flush할 때 엔티티의 생명주기 훅도 실행합니다. 그리고 `@ManyToMany` 컬렉션을 연결하기 전에 양쪽 행의 테넌트를 확인합니다.
- 쓰기 버퍼에서 `batchUpdate`를 켜면 `saveMany()`로 저장합니다. 그래서 배치 UPDATE로 갱신하는 행에도 검증과 생명주기 훅이 실행되고 구독자가 호출됩니다. 그리고 `@Version`이 오래된 행이 있으면 flush가 실패합니다.
- `saveMany()`는 저장된 행만 담은 배치를 배치 UPDATE로 갱신합니다. 이때 모든 `beforeUpdate` 훅은 UPDATE 전에 실행되고 모든 `afterUpdate` 훅은 UPDATE 뒤에 실행됩니다. 3.x에서는 행마다 `beforeUpdate`와 `afterUpdate`가 번갈아 실행됐습니다. 자세한 내용은 [기존 행 갱신](./entity-manager-writes.md#기존-행-갱신)에 있습니다.
- `register()`는 서버에 연결한 뒤 실패하면 그 연결을 닫습니다. 그 뒤에 같은 EntityManager로 쿼리를 실행하면 `ORM_NOT_CONNECTED` 에러가 납니다. 3.x에서는 연결이 열린 채로 남아서 쿼리가 실행됐습니다. 자세한 내용은 [실패한 시도로 치는 경우](./configuration.md#실패한-시도로-치는-경우)에 있습니다.
- 연결 옵션 `timezone`이 이제 적용됩니다. 3.x는 이 옵션을 알 수 없는 옵션이라고 경고하고 무시했습니다. 그래서 이미 `timezone`을 지정한 설정에서는 세션 타임존이 바뀝니다. 자세한 내용은 [날짜와 타임존](./timezone.md#timezone-옵션)에 있습니다.
- `type: "mysql"`로 MariaDB 서버에 연결하면 ORM이 서버 버전마다 한 번 경고를 남깁니다. 동작은 MySQL 기준 그대로입니다. 그래서 MariaDB에는 `type: "mariadb"`를 지정하세요. 자세한 내용은 [MySQL / MariaDB](./configuration.md#mysql-mariadb)에 있습니다.
- ESM 프로젝트의 타입 검사는 ESM 빌드에서 생성한 타입 선언을 기준으로 합니다. 대상은 `"type": "module"`이고 `moduleResolution`이 `node16`, `nodenext`, `bundler` 중 하나인 프로젝트입니다. 선언된 API는 이전과 같습니다. 다만 `import orm from "@stingerloom/orm"` 같은 default import는 이제 컴파일 에러가 납니다. ESM 빌드에는 default export가 없습니다. 그래서 이 코드는 Node에서 예전에도 런타임에 실패했습니다.

변경 사항 전체와 각각의 이유는 [변경 이력](https://github.com/biud436/stingerloom-orm/blob/main/CHANGELOG.md)에 있습니다.
