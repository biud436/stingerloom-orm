# 4.0 업그레이드

4.0에서 바뀐 것은 크게 세 가지입니다. 첫째, 드라이버 에러를 그대로 던지던 곳에서 이제 코드가 있는 `OrmError`를 던집니다. 둘째, 스키마로 만들 수 없는 관계 선언은 `register()`에서 거부합니다. 셋째, 조회한 엔티티를 그대로 `save()`할 때와 쓰기 버퍼에서 데이터가 사라지던 경로를 막았습니다. 그리고 Prisma 스키마 임포터(importer)를 제거했습니다.

대부분의 애플리케이션은 버전을 올린 뒤 세 곳만 확인하면 됩니다. 첫째는 드라이버 에러 코드를 읽는 에러 처리 코드입니다. 둘째는 기존 데이터베이스에서 처음 실행하는 `synchronize`입니다. 셋째는 트랜잭션 안에서 실행할 수 없는 SQL 문이 있는 마이그레이션입니다.

MySQL과 MariaDB 프로젝트는 `mysql2`도 3.23.1 이상으로 올려야 합니다. 자세한 내용은 [`mysql2` 최소 버전 3.23.1](#mysql2-최소-버전-3-23-1)에 있습니다.

```bash
pnpm add @stingerloom/orm@4
```

## 업그레이드 전 점검

아래 다섯 가지를 확인하면 손볼 곳이 거의 다 나옵니다.

1. 타입 검사를 실행합니다. 그리고 로깅을 켜고 테스트를 실행합니다. 4.0이 거부하는 선언이 있으면 `register()`가 그 이유를 담은 에러로 실패합니다. 나머지는 대부분 실행 중의 에러나 경고로 나타납니다. 다만 [결과가 달라지는 경우](#결과가-달라지는-경우)의 항목은 에러나 경고 없이 바뀌기도 합니다. 그러므로 이 절은 직접 읽어 보세요.

   ```bash
   npx tsc --noEmit
   ```

2. 에러 처리 코드에서 드라이버 에러 코드와 4.0에서 합친 코드를 찾습니다. 찾을 문자열은 `"23505"`, `"23503"`, `1062`, `1452`, `"ER_DUP_ENTRY"`, `"SQLITE_CONSTRAINT`, `"ORM_QUERY_ERROR"`, `"ORM_VALIDATION_ERROR"`, `instanceof Exception`입니다. 각각 무엇으로 바뀌는지는 [에러](#에러)에 있습니다.

3. 기존 데이터베이스에 `synchronize`로 처음 부팅하기 전에 바뀔 내용을 확인합니다.

   ```typescript
   await em.register({ /* ... */, synchronize: "dry-run" });
   ```

   `"dry-run"`은 기존 테이블의 컬럼을 변경하는 SQL을 실행하지 않고 로그로만 남깁니다. `double`과 `t.decimal()` 컬럼, 조인 컬럼, MySQL과 MariaDB의 `ENUM` 값 목록에서 변경이 나올 수 있습니다. 인덱스를 생성하는 SQL은 로그에 나오지 않습니다. 테이블마다 `Would register FKs/indexes for <table>` 한 줄만 나옵니다. 첫 부팅에서 생성되는 인덱스는 [첫 synchronize가 적용하는 스키마 변경](#첫-synchronize가-적용하는-스키마-변경)에 있습니다.

4. 마이그레이션에서 `CONCURRENTLY`, `VACUUM`, `ALTER TYPE ... ADD VALUE`, `PRAGMA foreign_keys`, `BEGIN`을 찾습니다. 이미 적용한 마이그레이션도 확인합니다. 새 데이터베이스에서는 모든 마이그레이션을 처음부터 실행하고 롤백할 때는 `down()`을 실행하기 때문입니다. 이런 SQL 문을 쓰는 마이그레이션에는 이제 대부분 `transaction = false`를 지정해야 합니다. 이미 적용한 마이그레이션에 이 필드를 추가해도 [수정 경고](./migrations.md#마이그레이션-수정-감지)는 나오지 않습니다. 자세한 내용은 [트랜잭션 안에서 실행되는 마이그레이션](#트랜잭션-안에서-실행되는-마이그레이션)에 있습니다.

5. `@Transactional()`을 `@UseGuards()`나 `@Cron()` 같은 다른 데코레이터보다 위에 쓴 메서드를 찾습니다. 이제 아래에 쓴 데코레이터가 적용됩니다. 자세한 내용은 [`@Transactional()` 아래의 데코레이터](#transactional-아래의-데코레이터)에 있습니다.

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

`ORM_TRANSACTION_ROLLBACK_FAILED`로 보고하던 두 경우의 코드도 바뀌었습니다.

- 데이터베이스가 COMMIT을 거부하면 COMMIT의 에러를 그대로 보고합니다. 예를 들어 지연된 외래 키 제약 조건을 위반하면 `ORM_FK_VIOLATION`입니다.
- 풀에서 연결을 얻지 못한 트랜잭션은 `ORM_CONNECTION_FAILED`로 실패합니다.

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

4.0에서 이 컬럼은 `number`로 조회됩니다. MySQL, MariaDB, PostgreSQL에서 3.x처럼 문자열로 조회하려면 `decimalMode: "string"`을 추가하세요.

`double` 컬럼에 `precision`이나 `scale`을 지정하면 `register()`와 `migrate:generate`가 `ORM_INVALID_CONFIG`로 실패합니다.

### DECIMAL 컬럼이 된 `t.decimal()`

`defineEntity`의 `t.decimal(10, 2)`는 정수 컬럼을 생성했습니다. 그래서 `12.34`를 저장하면 MariaDB에는 `12`가 들어갔고 PostgreSQL은 값을 거부했습니다. 이제 `DECIMAL(10, 2)`나 `NUMERIC(10, 2)`를 생성합니다. MySQL, MariaDB, PostgreSQL에서는 `synchronize: true`가 기존 컬럼도 변경합니다. 하지만 3.x에서 이미 잘린 소수 부분은 복구되지 않습니다. 이런 값은 원본 데이터로 고치세요. SQLite는 컬럼의 타입을 바꿀 수 없습니다. 그래서 테이블을 다시 생성할 때까지 경고를 로그로 남깁니다. 다만 SQLite에서는 3.x에서도 소수 부분이 그대로 저장됐습니다.

### 참조하는 컬럼의 타입을 따르는 조인 컬럼

3.x는 `references`나 `referencedColumn`으로 기본 키가 아닌 컬럼을 참조하는 관계에서도 조인 컬럼을 기본 키의 타입으로 생성했습니다. `@RelationColumn`에 `type`을 지정하지 않은 경우입니다. 예를 들어 `VARCHAR(40)` 컬럼을 참조해도 조인 컬럼은 정수였습니다. 이제 조인 컬럼은 참조하는 컬럼의 타입을 따릅니다. 기존 조인 컬럼의 타입이 다르거나 길이가 짧으면 `synchronize: true`가 변경합니다. 기존 행의 조인 컬럼 값도 확인하세요. 3.x의 `save()`는 관련 객체를 받으면 참조하는 컬럼의 값 대신 그 객체의 기본 키를 저장했습니다.

PostgreSQL은 `INTEGER`를 `UUID`로 바꿀 수 없습니다. 이런 조인 컬럼은 `synchronize`를 실행하기 전에 삭제하세요. 그러면 `synchronize`가 `UUID` 컬럼을 새로 생성합니다. 삭제한 컬럼의 값은 남지 않습니다. SQLite는 테이블을 다시 생성할 때까지 경고를 로그로 남깁니다.

### 고유 인덱스가 생기는 소유 측 `@OneToOne`

소유 측 `@OneToOne`의 조인 컬럼은 평범한 외래 키였습니다. 그래서 소유 측의 두 행이 같은 행을 가리킬 수 있었습니다. 이때 역방향 측에는 마지막에 조회한 행이 들어갔습니다. 이제 `synchronize`와 생성한 마이그레이션은 이 컬럼에 `uq_<table>_<column>` 인덱스를 생성합니다. 같은 행을 가리키는 두 번째 행을 저장하면 `ORM_UNIQUE_VIOLATION`으로 실패합니다. NULL인 조인 컬럼은 중복으로 세지 않습니다.

`synchronize`는 기존 테이블에도 인덱스를 추가합니다. 하지만 이미 여러 행이 같은 관련 행을 가리키고 있으면 인덱스를 생성할 수 없습니다. 이 경우 기본값인 `continueOnError`에서는 에러를 로그로 남깁니다. `continueOnError`를 끄면 부팅을 멈춥니다. 먼저 중복을 정리하세요. 인덱스를 생성하지 않으려면 `@OneToOne`에 `unique: false`를 지정합니다.

```typescript
@OneToOne(() => Profile, { unique: false })
```

### 새로 생성되는 인덱스

3.x의 `synchronize`가 생성하지 않던 인덱스 두 가지도 생성합니다. 기존 테이블에도 생성합니다.

- `SINGLE_TABLE` 계층의 자식이 선언한 인덱스. 루트의 테이블에 생성합니다. 중복된 값이 있으면 고유 인덱스를 생성할 수 없으므로 먼저 중복을 정리하세요. 정리하지 않으면 위의 `@OneToOne` 고유 인덱스처럼 에러를 로그로 남기거나 부팅을 멈춥니다.
- PostgreSQL의 `@JsonIndex` 인덱스. 3.x의 마이그레이션이 생성한 `using: "btree"` 인덱스는 쿼리 빌더의 어떤 조건에도 쓰이지 않았습니다. 인덱스의 표현식은 `profile #>> '{contact,email}'`인데 조건의 표현식은 `profile -> 'contact' ->> 'email'`이었기 때문입니다. 4.0은 조건과 같은 표현식으로 인덱스를 생성합니다. 다만 같은 이름의 인덱스가 이미 있으면 그대로 둡니다. 그러므로 예전 인덱스는 마이그레이션에서 삭제하세요. 새 인덱스는 그 마이그레이션에서 생성하거나 `synchronize`에 맡기세요.

### 3.x에서 적용되지 않던 변경

3.x의 `synchronize`는 아래 변경을 적용하지 않았습니다. 부팅할 때마다 경고만 남기거나 변경을 감지하지 못했습니다. 4.0의 `synchronize: true`는 이 변경을 적용합니다. 그러므로 `"dry-run"`의 로그에서 먼저 확인하세요.

- PostgreSQL에서 텍스트 컬럼을 다른 타입으로 바꾸는 변경. `VARCHAR`를 `INTEGER`로 바꾸는 경우가 그 예입니다.
- MySQL과 MariaDB에서 기본 키와 이 키를 참조하는 조인 컬럼의 타입을 함께 바꾸는 변경. `INT`를 `BIGINT`로 바꾸는 경우가 그 예입니다.
- `@ManyToMany` 조인 테이블의 컬럼 타입을 각 컬럼이 참조하는 기본 키의 타입에 맞추는 변경. SQLite에서는 바꾸지 않습니다.
- 엔티티에서 제거했지만 인덱스가 사용하는 컬럼을 삭제하는 변경. 3.x에서 SQLite는 이런 컬럼을 남겨 두었습니다. MariaDB는 여러 컬럼의 고유 인덱스가 사용하는 컬럼을 남겨 두었습니다. 컬럼을 삭제하면 값도 사라집니다. 필요한 값은 먼저 옮기세요.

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
| `@ManyToOne`이나 소유 측 `@OneToOne`에 새 인스턴스를 넣고 버퍼에 persist하지도 저장하지도 않은 채 `WriteBuffer.flush()`. `cascade: false`와 `manyToManySync: true`를 지정한 버퍼에서는 `@ManyToMany` 컬렉션에 넣은 새 인스턴스도 해당합니다 | 외래 키를 NULL로 저장하거나 연결을 저장하지 않음 | `InvalidQueryError`와 롤백. 큐는 유지되므로 관련 인스턴스를 persist하고 다시 flush하면 됩니다 |
| `@OneToOne`에 대상의 기본 키가 아닌 컬럼을 가리키는 `@RelationColumn({ referencedColumn })` | 무시하고 기본 키를 사용 | `register()`에서 `ORM_SCHEMA_ERROR`. `referencedColumn`을 지정한 `@ManyToOne`과 조인 컬럼의 `@UniqueIndex`를 대신 씁니다 |
| 대상에 없는 컬럼을 가리키는 `@ManyToOne`의 `references`나 `referencedColumn` | 그 이름을 제약 조건에 그대로 씀 | `register()`에서 `ORM_SCHEMA_ERROR`. 속성 이름은 컬럼 이름으로 바꿔 해석합니다 |
| 복합 기본 키 엔티티를 가리키면서 `referencedColumn`이 없는 `@ManyToOne`이나 소유 측 `@OneToOne` | 첫 번째 키 컬럼을 가리키는 외래 키를 생성한 뒤 모든 쓰기가 `foreign key mismatch`로 실패 | `register()`에서 `ORM_SCHEMA_ERROR`. `@RelationColumn([...])`에 키 컬럼마다 조인 컬럼을 하나씩 적습니다([복합 외래 키](./relations-composite-keys.md)) |
| 같은 `joinTable.name`에 다른 컬럼을 선언한 `@ManyToMany` 두 개 | 두 번째 관계가 첫 번째 관계의 테이블을 사용 | `register()`에서 두 관계를 함께 알리는 `ORM_SCHEMA_ERROR` |
| `SINGLE_TABLE` 루트의 서브클래스에 루트와 다른 테이블 이름을 준 `@Entity({ name })` | 모든 읽기와 쓰기가 "no such table"로 실패 | 선언 시점에 `ORM_SCHEMA_ERROR` |
| `createQueryBuilder().where(5)`, `.where(new Date())`, `.where(undefined)`, `createUpdateBuilder().where()`에 넘긴 문자열 | 모든 행을 조회하거나 아무 행도 조회하지 않거나 아무것도 갱신하지 않음 | 메서드 이름을 알리는 `InvalidQueryError` |
| `upsert()`, `insertIgnore()`, `batchUpsert()`, `createInsertBuilder().onConflict()`의 충돌 컬럼으로 지정한 존재하지 않는 이름 | 드라이버의 unknown column 에러. MySQL에서는 아무 반응 없음 | 가장 가까운 이름을 알리는 `InvalidQueryError`. 속성 키와 외래 키 섀도 속성은 컬럼 이름으로 바꿉니다 |
| `*/`가 든 텍스트를 넘긴 `SelectQueryBuilder.hint()` | 주석이 끝나고 나머지가 SQL로 실행됨 | `InvalidQueryError` |
| MySQL과 MariaDB에서 서버가 값을 바꾸거나 행을 버리는 `insertIgnore()`, `createInsertBuilder().doNothing()`, `attachRelation()`. NOT NULL 컬럼의 NULL, 너무 긴 값, 외래 키 위반이 이런 경우입니다 | 바뀐 값을 저장하거나 행을 버리고 `affected: 0`을 반환 | 외래 키 위반은 `ForeignKeyViolationError`. 그 밖에는 `ORM_INVALID_QUERY`이고 `cause`에 서버의 `errno`와 `sqlMessage`가 들어 있습니다. 중복 키는 예전처럼 건너뜁니다 |
| `timezone: "local"`, MySQL과 MariaDB에서 `"Asia/Seoul"` 같은 타임존 이름을 준 `timezone` | 알 수 없는 옵션이라고 경고하고 무시 | `register()`에서 `ORM_INVALID_CONFIG`. 옵션을 지정하지 않거나 `"+09:00"` 같은 오프셋을 씁니다 |
| SQLite에서 트랜잭션 안의 `REQUIRES_NEW` | 바깥 트랜잭션을 롤백하고 나머지 작업을 SQL 문 하나씩 커밋 | BEGIN 전에 `ORM_UNSUPPORTED_OPERATION`. 바깥 트랜잭션은 그대로입니다 |
| `tenantStrategy: "tenant_column"`에서 관계나 `@Column({ name: "tenant_id" })` 속성이 다른 테넌트를 가리키는 쓰기 | 그 테넌트의 행으로 저장 | `ORM_TENANT_MISMATCH` |
| 다른 EntityManager가 사용하는 엔티티를 이름이 달라지는 `namingStrategy`로 `register()` | 첫 번째 EntityManager가 조회하던 컬럼의 이름까지 바꿈 | `ORM_INVALID_CONFIG`. 첫 번째 EntityManager는 계속 동작합니다. 두 EntityManager에 같은 `namingStrategy`를 지정하세요 |
| 트랜잭션 안의 `Promise.all`에서 다른 SQL 문이 실패한 뒤에 보낸 SQL 문 | 코드가 없는 에러. SQL 문이 따로 커밋되는 경우도 있음 | `ORM_NOT_CONNECTED`. SQL 문은 실행되지 않습니다([병렬 SQL 문](./transactions.md#statements-in-parallel)) |
| `type: "sqlite"`에 지정한 `replication` | 허용 | `register()`에서 `ORM_INVALID_CONFIG` |

## 결과가 달라지는 경우

### 트랜잭션 안에서 실행되는 마이그레이션

PostgreSQL과 SQLite에서는 `up()`이나 `down()`의 SQL 문과 `__migrations`의 기록을 함께 커밋하거나 롤백합니다. 3.x는 SQL 문을 하나씩 커밋했습니다. 그래서 마이그레이션이 중간에 실패하면 앞에서 실행한 SQL 문의 결과가 남았습니다.

트랜잭션 안에서 실행할 수 없는 SQL 문도 있습니다.

- PostgreSQL은 `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY`, `VACUUM`을 거부합니다. `ALTER TYPE ... ADD VALUE`로 추가한 값을 같은 마이그레이션에서 쓰는 SQL 문도 거부합니다.
- SQLite는 트랜잭션 안에서 `PRAGMA foreign_keys`를 무시합니다. 그래서 러너가 이 SQL 문을 거부합니다. `VACUUM`이나 `BEGIN`을 직접 실행하는 마이그레이션도 실패합니다.

이런 SQL 문이 있는 마이그레이션은 이제 실패합니다. 실행하려면 `transaction = false`를 지정하세요.

```typescript
export class AddEmailIndex extends Migration {
  readonly transaction = false;
  // ...
}
```

MySQL과 MariaDB는 예전처럼 트랜잭션 없이 마이그레이션을 실행합니다. 자세한 내용은 [마이그레이션과 트랜잭션](./migrations.md#마이그레이션과-트랜잭션)에 있습니다.

업그레이드한 뒤 `migrate:run`, `migrate:rollback`, `migrate:status` 중 하나를 처음 실행하면 `__migrations`에 `checksum` 컬럼이 추가됩니다. 그래서 데이터베이스 사용자에게 이 테이블을 변경할 권한이 있어야 합니다. SQLite에서는 데이터베이스 파일과 같은 디렉터리에 잠금 파일을 생성합니다. `app.db`의 잠금 파일은 `app.db-stingerloom_migration_lock`입니다. 이 디렉터리에는 쓰기 권한이 있어야 합니다. 잠금 파일은 실행이 끝난 뒤에도 남으므로 버전 관리에서 제외하세요.

### 비교 항목이 늘어난 `migrate:generate`

이제 기존 테이블의 인덱스, 외래 키, 컬럼 기본값도 비교합니다. 그래서 업그레이드한 뒤 처음 생성한 파일에는 예전부터 있던 차이를 고치는 SQL 문이 들어갈 수 있습니다. 빠진 인덱스를 생성하는 SQL 문, 바뀐 `onDelete`를 적용하는 SQL 문, 엔티티에서 제거한 인덱스를 삭제하는 `DROP INDEX`, SQLite 테이블을 다시 생성하는 SQL 문이 그 예입니다. [첫 synchronize가 적용하는 스키마 변경](#첫-synchronize가-적용하는-스키마-변경)에 있는 컬럼 변경도 이 파일에 들어갑니다. 실행하기 전에 파일을 읽어 보세요. 비교하지 않는 항목은 [Schema Diff가 비교하지 않는 항목](./migrations.md#schema-diff가-비교하지-않는-항목)에 있습니다.

### `@Transactional()` 아래의 데코레이터

3.x의 `@Transactional()`은 아래에 쓴 데코레이터가 메서드에 저장한 메타데이터를 없앴습니다. 그래서 아래처럼 쓴 가드는 실행되지 않았습니다.

```typescript
@Transactional()
@UseGuards(AdminGuard) // 3.x에서는 무시되고 4.0에서는 적용됩니다
async remove(id: number) { /* ... */ }
```

`@UsePipes()`와 `@Cron()`처럼 메타데이터를 저장하는 다른 데코레이터도 같습니다. 이런 메서드를 하나씩 확인하세요. 가드가 요청을 거부하기 시작하거나 실행되지 않던 작업이 실행될 수 있습니다. `@Get()` 같은 라우트 데코레이터를 아래에 쓴 메서드도 확인하세요. 3.x에서 404로 응답하던 라우트가 이제 요청을 처리합니다.

### 관계의 키와 이름이 같은 속성

관계 `club`과 별개의 컬럼 속성 `clubId`가 함께 있는 엔티티라면 이 항목을 확인하세요. `club`의 조인 컬럼이 `club_ref`이면 3.x는 두 컬럼의 값을 섞었습니다.

- `club_ref`를 `@Column`으로 선언하지 않은 경우: 조회할 때마다 `club`의 키가 `clubId`에 들어갔습니다. 그 행을 저장하면 `clubId` 컬럼의 값이 이 키로 바뀌었습니다.
- `@Column({ name: "club_ref" }) clubRef`를 선언한 경우: 행을 저장하면 `clubId`의 값이 `club_ref`에 들어갔습니다.

이제 두 컬럼은 서로 영향을 주지 않습니다. `@Column`으로 선언하지 않은 조인 컬럼의 키는 조회한 엔티티의 `club_ref` 속성에 들어갑니다. 관계에 `fkProperty`를 지정했으면 그 속성에 들어갑니다. 기존 행에서 두 컬럼의 값이 맞는지 확인하세요.

조인 컬럼을 같은 이름의 속성으로 선언하면 외래 키 값은 그 속성에만 들어갑니다. 예를 들어 `@RelationColumn({ name: "club_id" }) club`과 `@Column() club_id`를 함께 선언했다면 `club_id`를 읽으세요. 3.x는 `club_id` 대신 `clubId`에 값을 넣었습니다.

### 엔티티에서 빠지는 로드하지 않은 단일 값 관계

`relations`를 지정한 조회는 조인한 엔티티의 나머지 `@ManyToOne`과 소유 측 `@OneToOne`을 `null`로 채웠습니다. 이 `null`은 관련 행이 없다는 뜻이었습니다. 그래서 조회한 엔티티를 그대로 저장하면 외래 키가 NULL로 바뀌었습니다. 예를 들어 `find(Comment, { relations: ["post"] })`로 조회하고 고친 뒤 `save()`하면 `author_id`가 NULL이 됐습니다. 이제 로드하지 않은 관계는 엔티티에 넣지 않으므로 `undefined`입니다. `relations` 없는 조회는 원래 이렇게 동작했습니다. 로드했지만 관련 행이 없는 관계는 예전처럼 `null`입니다. 이런 관계가 있는 엔티티를 저장해도 외래 키는 유지됩니다.

로드하지 않은 관계를 `=== null`로 검사하던 코드는 `== null`로 바꾸거나 그 관계를 로드해야 합니다.

### 차례로 대기하는 SQLite 트랜잭션

SQLite는 연결이 하나뿐입니다. 예전에는 겹친 트랜잭션들이 이 연결에서 뒤섞여 실행됐습니다. 그래서 동시에 실행한 `save()` 두 개가 모두 실패를 보고했는데 일부 행은 테이블에 남는 일이 있었습니다. 이제 ORM이 여는 트랜잭션은 열려 있는 트랜잭션이 끝날 때까지 기다립니다. 트랜잭션 밖의 읽기와 쓰기도 마찬가지로 기다립니다. 기다리던 작업은 `pool.acquireTimeoutMs`가 지나면 `ORM_CONNECTION_FAILED`로 실패합니다. 기본값은 30초입니다.

트랜잭션 안에서 트랜잭션 밖의 작업을 await하면 그 작업이 기다리는 연결을 트랜잭션이 쥐고 있게 됩니다. 그러면 양쪽이 제한 시간까지 기다립니다. 다른 요청이 만든 promise를 await하는 경우가 그런 예입니다. 트랜잭션 밖의 작업은 트랜잭션 콜백 안으로 옮기거나 트랜잭션이 끝난 뒤에 실행하세요. 자세한 내용은 [SQLite의 트랜잭션](./transactions.md#transactions-on-sqlite)에 있습니다.

### 날짜만 저장하는 SQLite의 `date` 컬럼

3.x는 SQLite의 `date` 컬럼에 `Date`의 시점을 저장했습니다. 그래서 서울의 자정은 `2026-12-31T15:00:00.000Z`로 저장됐습니다. 이제 MySQL과 PostgreSQL처럼 로컬 날짜인 `2027-01-01`을 저장합니다. 조건도 이 날짜로 비교합니다([SQLite의 `date` 컬럼](./timezone.md#sqlite의-date-컬럼)). 이 컬럼에 `transformer`가 있다면 `from`도 `2027-01-01` 같은 텍스트를 받습니다. `new Date("2027-01-01")`은 로컬 자정이 아니라 UTC 자정이므로 주의하세요.

3.x가 저장한 행은 예전과 같은 날짜로 조회됩니다. 하지만 조건으로는 더 이상 찾지 못합니다. 날짜가 기본 키에 들어 있으면 `save()`도 그 행을 찾지 못합니다. 그래서 `date` 컬럼마다 한 번씩 변환해야 합니다. `date` 컬럼을 참조하는 외래 키도 함께 변환합니다. 다음 SQL 문은 애플리케이션과 같은 타임존에서 실행하세요.

```sql
UPDATE events SET day = date(day, 'localtime') WHERE day LIKE '%Z';
```

### `transformer`를 적용하는 쿼리 빌더 조건

3.x의 `where()`와 `whereIn()`은 컬럼의 `transformer.to`로 값을 변환한 뒤 비교했습니다. 반면 `whereNotIn()`과 `whereBetween()`은 넘긴 값을 그대로 비교했습니다. `andWhereGroup()`과 `orWhereGroup()` 안의 조건도 마찬가지였습니다. 이제 모두 값을 변환합니다. 엔티티의 속성에 담기는 값을 그대로 넘기세요. 그동안 변환하지 않던 조건에 넘기려고 값을 직접 변환했다면 그 코드는 제거하세요.

```typescript
// transformer가 price를 센트 단위로 변환합니다
qb.whereBetween("price", 1000, 2000); // 3.x
qb.whereBetween("price", 10, 20); // 4.0
```

직접 변환한 값을 넘기면 두 번 변환됩니다. 이때 쿼리는 에러 없이 다른 행을 반환합니다. 그래서 `transformer`나 커스텀 컬럼 타입을 쓰는 엔티티를 하나씩 확인해야 합니다. raw `sql` 조각과 `qAlias` 조건에는 예전처럼 저장된 값을 넘깁니다. 자세한 내용은 [컬럼 트랜스포머](./entities.md#컬럼-트랜스포머)에 있습니다.

### 값의 타입에 따라 비교하는 JSON 경로 조건

3.x에서는 `u.profile.personal.age.gte(18)` 같은 JSON 컬럼의 경로 조건이 일부 값에서 잘못된 행을 반환했습니다. 이때 에러는 발생하지 않았습니다.

| 조건 | 3.x의 동작 |
|---|---|
| PostgreSQL에서 숫자를 넘긴 `.gt()` / `.gte()` / `.lt()` / `.lte()` / `.between()` | 텍스트로 비교했습니다. 그래서 `9`를 `18`보다 크다고 판단했습니다. |
| MySQL과 MariaDB의 `.eq(true)` / `.eq(false)` | `true`는 어떤 행과도 일치하지 않았습니다. `false`는 `true`인 행과도 일치했습니다. |
| MySQL과 MariaDB에서 값이 JSON `null`인 경로의 `.isNull()` | 일치하지 않았습니다. `.as()`는 `"null"`이라는 텍스트를 반환했습니다. |
| SQLite에서 배열에 쓴 `.contains("blue")`와 값이 `null`인 키에 쓴 `.hasKey()` | 일치하지 않았습니다. |
| PostgreSQL과 MySQL에서 넘긴 `Date` | JSON에 저장되는 ISO 문자열과 다른 형식으로 비교했습니다. |
| `.eq(null)` / `.neq(null)` | 어떤 행과도 일치하지 않았습니다. 이제 각각 `.isNull()`, `.isNotNull()`과 같습니다. |

MySQL의 `.eq("true")`나 캐스트를 넣은 `sql` 조각처럼 이 문제를 우회한 코드는 그대로 동작합니다. 이제는 제거해도 됩니다. PostgreSQL에서 경로의 텍스트에 만든 인덱스는 숫자의 범위 조건에 더 이상 쓰이지 않습니다. 그 대신 숫자로 변환한 값에 인덱스를 만드세요. 자세한 내용은 [값의 비교 방식](./query-builder-json.md#값의-비교-방식)에 있습니다.

### 쿼리 빌더 표현식의 값과 피연산자

`qAlias()`와 `Expressions`의 다음 표현식은 3.x에서 결과가 달랐습니다.

| 표현식 | 3.x의 동작 |
|---|---|
| PostgreSQL에서 결과가 숫자나 불리언인 `CASE`: `iff()`, `mapValues()`, `cases()`, `caseBuilder()`, `buckets()` | `1` 대신 `"1"`이라는 텍스트를 반환했습니다. `.gt()`와 `orderBy()`도 텍스트로 비교했습니다. 그래서 `10`을 `9`보다 작다고 판단했습니다. |
| `.floatValue()` | MySQL과 MariaDB에서는 정수로 반올림했습니다. PostgreSQL에서는 여섯 자리 정도까지만 정확했습니다. |
| `u.email.eq(u.profile.email)`처럼 피연산자로 쓴 JSON 경로나 집계 | 객체를 그대로 전송했습니다. PostgreSQL에서는 어떤 행과도 일치하지 않았습니다. 다른 데이터베이스에서는 에러가 발생했습니다. |
| PostgreSQL의 `.concat("x")`, 정수 컬럼의 `.add(0.5)`, `double` 컬럼의 `.round(1)` | 에러가 발생했습니다. |
| SQLite의 `.length()` | 에러가 발생했습니다. |
| SQLite의 `.concat(1)` | `1.0`을 붙였습니다. |

PostgreSQL에서 `CASE`의 결과를 `row.flag === "1"`처럼 문자열로 비교하던 코드는 숫자와 비교하도록 고쳐야 합니다.

### 날짜 표현식의 결과

| 표현식 | 3.x의 동작 |
|---|---|
| PostgreSQL에서 일, 시, 분, 초 단위로 쓴 `dateDiff()` | 반올림했습니다. 그래서 40시간이 2일이었습니다. 이제는 다른 데이터베이스처럼 다 채운 단위만 셉니다. |
| SQLite에서 시, 분, 초 단위로 쓴 `dateDiff()` | 1만큼 작은 값이 자주 나왔습니다. 10분이 9분이 되기도 했습니다. |
| SQLite에서 월과 연 단위로 쓴 `dateDiff()` | 근삿값이었습니다. 2월 1일부터 3월 1일까지가 0개월이었습니다. |
| SQLite에서 저장된 날짜와 비교한 `.addDays()` 등 | 저장된 날짜와 텍스트 형식이 달랐습니다. 그래서 같은 날의 비교 결과가 틀렸습니다. 이제 이 표현식을 조회하면 `2027-01-17 12:00:00`이 아니라 `2027-01-17T12:00:00.000Z`가 반환됩니다. |
| SQLite의 `.addMonths()` / `.addYears()` | 1월 31일에 한 달을 더하면 3월 3일이었습니다. 이제는 2월 28일입니다. |
| SQLite의 `currentTimestamp()`와 `currentDate()` | `currentTimestamp()`는 `CURRENT_TIMESTAMP`의 텍스트를 반환했습니다. 이 텍스트는 같은 날에 저장된 어떤 시각보다도 작게 비교됐습니다. `currentDate()`는 UTC 날짜를 반환했습니다. |
| MySQL과 MariaDB에서 `.addHours(1.5)`처럼 소수를 넘긴 경우 | 정수 단위로 반올림했습니다. |

이 표현식으로 만든 `@ComputedColumn`은 기존 테이블에서 예전 식을 유지합니다. `synchronize`가 생성 컬럼을 비교하지 않기 때문입니다. 식을 바꾸려면 컬럼을 삭제하고 다시 추가하세요.

### 소프트 삭제된 행을 읽지 않는 `em.pipe()`

예전의 raw 파이프라인은 소프트 삭제된 행까지 모든 행을 읽었습니다. 그리고 `withDeleted`를 거부했습니다. 이제는 `find()`처럼 `@DeletedAt` 컬럼에 값이 있는 행을 읽지 않습니다. 모든 배치와 `count()`에 같은 규칙이 적용됩니다. 전체 내보내기나 하드 삭제 작업처럼 모든 행을 읽어야 하는 파이프라인에는 새 옵션을 넘기세요.

```typescript
em.pipe(User, { withDeleted: true });
```

`@DeletedAt`이 없는 엔티티에서는 예전과 같은 행을 읽습니다. 자세한 내용은 [소프트 삭제된 행](./raw-pipeline.md#소프트-삭제된-행)에 있습니다.

### 페이지 조회의 기본 키 정렬

아래 조회는 `orderBy` 뒤에 기본 키를 추가합니다. `orderBy`가 없으면 기본 키로 정렬합니다.

- `skip`, `take`, `limit` 튜플을 지정한 `find()`와 `findAndCount()`
- `findWithPage()`
- 쿼리 빌더의 `paginate()`와 `paginatePartial()`
- EntityManager, 리포지토리, 쿼리 빌더의 `stream()`과 `streamBatch()`
- `em.pipe()`

3.x에서는 정렬 값이 같은 행의 순서가 페이지나 배치마다 달라질 수 있었습니다. 그래서 어떤 행은 어디에도 나오지 않고 어떤 행은 두 번 나왔습니다.

- 이런 조회의 SQL이 바뀝니다. SQL을 비교하는 테스트가 있으면 고치세요.
- 정렬 값이 같은 행은 기본 키 순서로 반환합니다. 방향은 `orderBy`의 마지막 컬럼을 따릅니다. 다른 순서가 필요하면 `orderBy`에 지정하세요.
- `orderBy` 없이 `take`만 지정한 조회도 기본 키로 정렬합니다. 조건에 맞는 행이면 어느 행이든 괜찮을 때는 `limit`에 숫자 하나를 지정하세요. 이때는 정렬을 추가하지 않습니다.

정렬하는 컬럼의 인덱스는 이런 조회에도 그대로 쓰입니다. 자세한 내용은 [정렬 값이 같은 행](./pagination.md#정렬-값이-같은-행)에 있습니다.

### 그 밖의 변경

- `select()`에 집계 함수나 `.as()` 표현식을 넘기면 `getMany()`와 `getPartialMany()`가 반환하는 행의 타입에 별칭마다 속성이 생깁니다. 3.x에서는 `any`였습니다. `count()`의 타입은 `string | number`이고 `sum()`과 `avg()`는 `null`일 수도 있습니다. 그래서 `rows[0].total.toFixed()`는 컴파일되지 않습니다. 값을 먼저 변환하세요.
- 3.x에서 `@ManyToMany`의 `cascade`는 아무 동작도 하지 않았습니다. 이제 `"insert"`, `"update"`, `true`를 지정하면 `save()`가 컬렉션의 행을 저장하고 연결합니다. 컬렉션을 저장하지 않으려면 이 옵션을 제거하세요. 그러면 컬렉션에 든 새 행은 저장하지 않고 `unknownWriteKeys` 정책에 따라 보고합니다. 자세한 내용은 [@ManyToMany의 cascade](./relations.md#manytomany의-cascade)에 있습니다.
- 한 연결의 트랜잭션 안에서 다른 연결의 EntityManager를 쓰면 SQL 문은 그 EntityManager의 데이터베이스에서 실행됩니다. 그래서 바깥 트랜잭션을 롤백해도 이 SQL 문은 롤백되지 않습니다. 3.x에서는 열려 있는 트랜잭션의 연결에서 실행됐습니다. 자세한 내용은 [여러 연결에 걸친 트랜잭션](./transactions.md#transactions-on-more-than-one-connection)에 있습니다.
- `retryOnDeadlock`은 트랜잭션을 여는 호출에서만 적용됩니다. 안쪽 호출에 지정했다면 트랜잭션을 여는 `em.transaction()`으로 옮기세요. `@Transactional()`은 이 옵션을 지원하지 않습니다. 그래서 바깥이 `@Transactional()` 메서드이면 `em.transaction()` 호출로 바꿔야 합니다.
- 3.x에서는 `cascade`를 지정한 `lazy: true` 관계를 로드하지 않고 행을 저장하면 관련 테이블에 빈 행이 생겼습니다. 이제는 생기지 않습니다. 아무 행도 참조하지 않는 빈 행이 남아 있는지 확인하고 삭제하세요.
- `save()`는 키의 `transformer`를 그 키를 담는 조인 컬럼에도 적용합니다. 관련 객체의 키를 직접 변환해서 넘기던 코드는 엔티티의 값을 그대로 넘기도록 고치세요.
- `JOINED` 엔티티에서 `...AndSelect()` 조인을 쓰면 `getRawMany()`와 `getPartialMany()`는 엔티티의 컬럼 이름에 별칭을 붙입니다. 예를 들어 `id`가 아니라 `d_id`입니다. 다른 엔티티는 원래 이렇게 동작했습니다.
- 서브클래스가 상속받은 컬럼을 다른 `name`으로 다시 선언하면 3.x는 두 컬럼에 모두 값을 썼습니다. 4.0은 한 컬럼에만 씁니다. 일반 부모 클래스를 상속한 엔티티는 서브클래스가 지정한 컬럼에 씁니다. `@Inheritance` 계층은 첫 선언의 컬럼에 씁니다. `synchronize: true`는 쓰지 않는 컬럼을 삭제합니다. 다른 모드에서는 그 컬럼을 직접 삭제하거나 NULL을 허용하도록 바꾸세요. 자세한 내용은 [상속받은 컬럼 다시 선언하기](./inheritance-mapping.md#상속받은-컬럼-다시-선언하기)에 있습니다.
- 쓰기 버퍼는 `@ManyToMany`의 `mappedBy` 쪽에서 바꾼 내용도 저장합니다. 로드하지 않은 컬렉션에 할당한 배열도 저장합니다. 이때 배열의 행을 추가하기만 하고 기존 행은 제거하지 않습니다. `@OneToMany`에는 `cascade: ["insert"]`가 필요합니다. 자세한 내용은 [로드하지 않은 컬렉션에 할당](./write-buffer.md#로드하지-않은-컬렉션에-할당)에 있습니다.
- `json`과 `jsonb` 컬럼은 `"hello"` 같은 일반 문자열을 JSON 문자열로 저장합니다. 3.x에서는 PostgreSQL과 MySQL, MariaDB가 이 값을 거부했습니다. SQLite는 따옴표가 없는 텍스트로 저장했습니다. SQLite에 이렇게 저장된 행은 지금도 읽을 수 있습니다. 하지만 이 컬럼의 조건으로는 찾지 못합니다. `UPDATE docs SET body = json_quote(body) WHERE NOT json_valid(body)`를 한 번 실행해서 변환하세요. 자세한 내용은 [자동 stringify / parse](./entities.md#자동-stringify-parse)에 있습니다.
- `explain()`은 자체 SQL 문 대신 `find()`가 실행하는 SQL 문의 계획을 보여 줍니다. 조인과 상속도 반영합니다.
- `batchUpsert()`에서 행마다 지정한 컬럼이 다르면 `upsert()`와 같은 방식으로 씁니다. 그래서 행에서 생략한 컬럼을 더 이상 NULL로 덮어쓰지 않습니다.
- 여러 행을 삽입하는 INSERT에서 어떤 행만 생략한 컬럼에는 NULL 대신 컬럼의 기본값이 들어갑니다.
- 키를 직접 지정하는 엔티티나 복합 기본 키 엔티티를 `save()`하면 ORM은 행이 있으면 갱신하고 없으면 삽입합니다. 예전에는 키를 생성하는 방식에 따라 갱신과 삽입을 골랐습니다.
- `@UniqueIndex`, `@Index`, 충돌 대상에 관계의 속성 이름을 쓰면 그 관계의 조인 컬럼으로 해석합니다.
- `insertMany()`와 `upsert()`처럼 행 객체를 받는 쓰기 메서드가 외래 키를 정하는 기준이 `save()`와 같아졌습니다. 한 행에 관계와 외래 키 속성을 모두 지정하면 관계로 지정한 행의 키를 저장합니다. 3.x에서 이 메서드들은 외래 키 속성의 값을 저장했습니다. 자세한 내용은 [@RelationColumn 데코레이터](./relations.md#relationcolumn-데코레이터)에 있습니다.
- MySQL과 MariaDB에서 다른 고유 키가 충돌을 판정할 수 있으면 `upsert()`, `batchUpsert()`, `insertIgnore()`가 엔티티마다 한 번 경고를 남깁니다.
- `save()`와 일괄 쓰기 메서드, 캐스케이드, 쓰기 버퍼는 `@Inheritance` 서브클래스의 객체를 실제 클래스로 저장합니다. 루트 엔티티를 지정해도 같습니다. 다만 일괄 쓰기 메서드는 `JOINED` 서브클래스의 객체를 거부합니다. 3.x가 루트 클래스로 저장한 행은 그대로 남습니다. 이런 행을 서브클래스의 객체로 다시 저장해도 서브클래스의 행으로 바뀌지 않습니다. 먼저 데이터베이스에서 행을 고치세요. 자세한 내용은 [루트로 서브클래스 저장하기](./inheritance-mapping.md#루트로-서브클래스-저장하기)에 있습니다.
- 쓰기 버퍼는 `@ManyToOne`과 소유 측 `@OneToOne`의 외래 키 값을 저장합니다. flush할 때 엔티티의 생명주기 훅도 실행합니다. 그리고 `@ManyToMany` 컬렉션을 연결하기 전에 양쪽 행의 테넌트를 확인합니다.
- 쓰기 버퍼에서 `batchUpdate`를 켜면 `saveMany()`로 저장합니다. 그래서 배치 UPDATE로 갱신하는 행에도 검증과 생명주기 훅이 실행되고 구독자가 호출됩니다. 그리고 `@Version`이 오래된 행이 있으면 flush가 실패합니다.
- `saveMany()`는 저장된 행만 담은 배치를 배치 UPDATE로 갱신합니다. 이때 모든 `beforeUpdate` 훅은 UPDATE 전에 실행되고 모든 `afterUpdate` 훅은 UPDATE 뒤에 실행됩니다. 3.x에서는 행마다 `beforeUpdate`와 `afterUpdate`가 번갈아 실행됐습니다. 자세한 내용은 [기존 행 갱신](./entity-manager-writes.md#기존-행-갱신)에 있습니다.
- `register()`는 서버에 연결한 뒤 실패하면 그 연결을 닫습니다. 그 뒤에 같은 EntityManager로 쿼리를 실행하면 `ORM_NOT_CONNECTED` 에러가 납니다. 3.x에서는 연결이 열린 채로 남아서 쿼리가 실행됐습니다. 자세한 내용은 [실패한 시도로 치는 경우](./configuration.md#실패한-시도로-치는-경우)에 있습니다.
- 연결 옵션 `timezone`이 이제 적용됩니다. 3.x는 이 옵션을 알 수 없는 옵션이라고 경고하고 무시했습니다. 그래서 이미 `timezone`을 지정한 설정에서는 세션 타임존이 바뀝니다. 자세한 내용은 [날짜와 타임존](./timezone.md#timezone-옵션)에 있습니다.
- `type: "mysql"`로 MariaDB 서버에 연결하면 ORM이 서버 버전마다 한 번 경고를 남깁니다. 동작은 MySQL 기준 그대로입니다. 그래서 MariaDB에는 `type: "mariadb"`를 지정하세요. 자세한 내용은 [MySQL / MariaDB](./configuration.md#mysql-mariadb)에 있습니다.
- ESM 프로젝트의 타입 검사는 ESM 빌드에서 생성한 타입 선언을 기준으로 합니다. 대상은 `"type": "module"`이고 `moduleResolution`이 `node16`, `nodenext`, `bundler` 중 하나인 프로젝트입니다. 선언된 API는 이전과 같습니다. 다만 `import orm from "@stingerloom/orm"` 같은 default import는 이제 컴파일 에러가 납니다. ESM 빌드에는 default export가 없습니다. 그래서 이 코드는 Node에서 예전에도 런타임에 실패했습니다.

변경 사항 전체와 각각의 이유는 [변경 이력](https://github.com/biud436/stingerloom-orm/blob/main/CHANGELOG.md)에 있습니다.
