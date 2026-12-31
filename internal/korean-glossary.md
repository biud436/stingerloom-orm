# 한국어 용어집

`docs/ko/`와 한국어 내부 문서에서 쓰는 이름입니다. 대상 하나에는 아래 이름 하나만 씁니다. 여기에 없는 용어를 새로 쓰려면 먼저 이 표에 추가합니다. 작성 규칙은 `AGENTS.md`의 "Korean Writing Rules"에 있습니다.

코드 이름은 번역하지 않습니다. `EntitySubscriber`, `findOne()`, `synchronize`처럼 백틱으로 감싼 이름은 그대로 둡니다.

## 대상을 가리키는 말

| 영어 | 쓰는 이름 | 쓰지 않는 이름 | 비고 |
|---|---|---|---|
| connection | 연결 | 커넥션 | 연결을 맺는 동작도 "연결합니다"로 씁니다. |
| connection pool | 연결 풀 | 커넥션 풀 | 문맥이 분명하면 "풀"로 줄입니다. |
| connection leak | 연결 누수 | 커넥션 누수 | |
| link | 연결 | 링크 | `@ManyToMany` 조인 테이블의 행 하나입니다. 데이터베이스 연결(connection)과는 문맥으로 구분합니다. |
| row | 행 | 레코드, 로우 | |
| column | 컬럼 | 열 | |
| table | 테이블 | | |
| entity | 엔티티 | 개체 | |
| repository | 리포지토리 | 레포지토리, 저장소 | |
| store | 저장소 | 스토어 | `cache.store`처럼 값을 보관하는 객체입니다. |
| statement | SQL 문 | 스테이트먼트, 구문 | "구문"은 문법(syntax)으로도 읽힙니다. |
| query | 쿼리 | 질의 | |
| transaction | 트랜잭션 | | |
| savepoint | 세이브포인트 | | |
| commit | 커밋 | | SQL 문을 가리킬 때는 `COMMIT`으로 씁니다. |
| rollback | 롤백 | | SQL 문을 가리킬 때는 `ROLLBACK`으로 씁니다. |
| tenant | 테넌트 | | |
| relation | 관계 | 연관, 연관관계 | |
| eager loading | 즉시 로딩 | eager 로딩 | 옵션 이름 `eager`는 그대로 씁니다. |
| lazy loading | 지연 로딩 | lazy 로딩 | |
| soft delete | 소프트 삭제 | soft delete, 논리 삭제 | |
| primary key | 기본 키 | PK, 프라이머리 키 | composite primary key는 복합 기본 키입니다. |
| foreign key | 외래 키 | FK | |
| composite foreign key | 복합 외래 키 | 복합 FK, 다중 컬럼 외래 키 | 컬럼 여러 개로 이루어진 외래 키입니다. 대상의 복합 기본 키를 참조합니다. |
| referential action | 참조 동작 | 외래 키 동작, 액션, 참조 무결성 액션 | `onDelete` / `onUpdate`로 지정하는 외래 키 제약 조건의 동작입니다. `CASCADE`, `RESTRICT`가 그 예입니다. |
| unique index | 고유 인덱스 | 유니크 인덱스 | |
| error | 에러 | 오류 | |
| exception | 예외 | | uncaught exception처럼 런타임 용어를 말할 때만 씁니다. 그 밖에는 에러입니다. |
| warning | 경고 | | |
| checksum | 체크섬 | 검사합 | 마이그레이션이 적용된 뒤에 수정되었는지 확인하려고 비교하는 값입니다. |
| in-memory database | 인메모리 데이터베이스 | 메모리 데이터베이스 | SQLite의 `:memory:`처럼 파일 없이 메모리에만 두는 데이터베이스입니다. |
| role | 롤 | 역할 | PostgreSQL의 role입니다. 처음 나올 때 원어를 붙입니다. |
| default value | 기본값 | 디폴트 값, 디폴트 | 컬럼의 기본값과 옵션의 기본값 모두 이 이름을 씁니다. MySQL이 타입마다 정한 컬럼 기본값은 암묵적 기본값입니다. 예를 들어 문자열은 `''`, 숫자는 `0`입니다. |
| strict SQL mode | strict SQL 모드 | 엄격 모드, strict 모드 | MySQL `sql_mode`의 `STRICT_TRANS_TABLES`, `STRICT_ALL_TABLES`입니다. TypeScript의 `strict` 설정은 strict 모드로 씁니다. |
| replica | 레플리카 | 복제본 | |
| subscriber | 구독자 | 서브스크라이버 | |
| lock | 잠금 | 락 | advisory lock은 어드바이저리 잠금입니다. |
| dialect | 다이얼렉트 | 방언 | |
| driver | 드라이버 | | |
| option | 옵션 | | 설정에 넘기는 항목 하나하나입니다. `register()`에 넘기는 각 항목이 그 예입니다. |
| configuration | 설정 | 구성 | 옵션 전체를 묶어 말할 때 씁니다. |
| callback | 콜백 | | |
| decorator | 데코레이터 | | |
| metadata | 메타데이터 | | |
| migration | 마이그레이션 | | |
| schema | 스키마 | | |
| index | 인덱스 | | |
| character set | 문자 집합 | 문자셋, 캐릭터셋 | 문자열을 저장하는 인코딩입니다. MySQL의 `utf8mb4`가 그 예입니다. |
| collation | 콜레이션 | 정렬 규칙, 데이터 정렬 | 문자열을 비교하고 정렬하는 규칙입니다. |
| operator class | 연산자 클래스 | 오퍼레이터 클래스 | PostgreSQL 인덱스가 컬럼 값을 비교하는 데 쓰는 연산자의 묶음입니다. 처음 나올 때 원어를 붙입니다. |
| partition | 파티션 | | 테이블 하나를 나누어 저장하는 단위입니다. 윈도 함수의 `PARTITION BY`로 나눈 행의 묶음도 파티션이라고 합니다. |
| sequence | 시퀀스 | 순번 | PostgreSQL에서 serial 컬럼의 값을 생성하는 객체입니다. |
| trigger | 트리거 | | 테이블의 행이 삽입, 갱신, 삭제될 때 자동으로 실행되는 데이터베이스 객체입니다. |
| virtual table | 가상 테이블 | | 모듈이 데이터를 읽고 쓰는 SQLite 테이블입니다. FTS5와 R*Tree가 그 예입니다. |
| shadow table | 섀도 테이블 | 보조 테이블 | 가상 테이블의 데이터를 실제로 저장하는 테이블입니다. FTS5가 `search` 테이블과 함께 생성하는 `search_content`가 그 예입니다. |
| view | 뷰 | | SELECT 문에 이름을 붙여 저장한 객체입니다. 테이블처럼 조회할 수 있습니다. |
| cache | 캐시 | | |
| tree shaking | 트리 셰이킹 | 트리 쉐이킹 | 번들러가 쓰지 않는 코드를 번들에서 빼는 최적화입니다. |
| plugin | 플러그인 | | |
| hook | 훅 | | |
| route | 라우트 | 경로 | 요청 주소와 그 요청을 처리하는 함수를 연결한 것입니다. NestJS와 Express에서 씁니다. |
| guard | 가드 | | NestJS에서 요청을 허용할지 판단하는 클래스입니다. 빈 `WHERE`를 거부하는 검사처럼 위험한 동작을 막는 코드도 가드라고 씁니다. |
| pipe | 파이프 | | NestJS에서 핸들러의 인자를 변환하거나 검증하는 클래스입니다. |
| interceptor | 인터셉터 | | NestJS에서 핸들러의 실행 전후에 동작을 추가하는 클래스입니다. |
| instance | 인스턴스 | | |
| timeout | 타임아웃 | 시간 초과 | |
| pagination | 페이지네이션 | 페이징 | |
| validation | 검증 | 유효성 검사 | |
| deprecated | deprecated | 더 이상 사용되지 않는, 폐기 예정 | |
| property | 속성 | 프로퍼티 | 엔티티 클래스의 필드도 속성입니다. |
| shadow property | 섀도 속성 | 섀도우 프로퍼티 | |
| unique (constraint, key) | 고유 제약 조건, 고유 키 | 유니크 | 고유 인덱스와 같은 규칙입니다. |
| conflict target | 충돌 대상 | 충돌 타깃 | upsert 계열 쓰기의 세 번째 인자나 `.onConflict()`로 지정하는 컬럼 목록입니다. 목록에 든 컬럼은 충돌 컬럼이라고 부릅니다. |
| payload | 페이로드 | | 쓰기 메서드에 넘기는 값을 담은 객체입니다. 이벤트가 리스너에 넘기는 객체도 페이로드라고 부릅니다. |
| discriminator column | 구분 컬럼 | 판별자, discriminator 컬럼 | 처음 나올 때 구분 컬럼(discriminator column)으로 씁니다. |
| discriminator value | 구분 값 | 판별자 값 | |
| lifecycle hook | 생명주기 훅 | 라이프사이클 훅 | |
| read replica | 읽기 레플리카 | 읽기 복제본, 리플리카 | |
| window function | 윈도 함수 | 윈도우 함수 | |
| race condition | 경쟁 상태 | 레이스 컨디션, 경쟁 조건 | 처음 나올 때 원어를 붙입니다. |
| deadlock | 데드락 | 교착 상태 | |
| lock table (InnoDB) | InnoDB 잠금 테이블 | 락 테이블 | InnoDB가 잠금 정보를 저장하는 메모리 영역입니다. 잠긴 테이블과 헷갈리지 않도록 InnoDB를 붙입니다. |
| SQL fragment | SQL 조각 | 프래그먼트 | |
| raw SQL | raw SQL | 원시 SQL | |
| hydrate | 하이드레이트 | 수화 | 조회한 행의 값으로 엔티티 인스턴스를 채우는 일입니다. |
| user | 사용자 | 유저 | 애플리케이션의 최종 사용자를 말합니다. |
| predicate | 조건 | 술어, 프레디킷 | WHERE에 들어가는 조건식입니다. |
| named connection | 이름 있는 연결 | 명명된 연결, 네임드 커넥션 | 처음 나올 때 원어를 붙입니다. |
| lost update | 갱신 손실 | 갱신 분실, 로스트 업데이트 | 처음 나올 때 원어를 붙입니다. |
| idempotent | 멱등 | | 처음 나올 때 멱등(idempotent)으로 씁니다. |
| typed builder | 타입 있는 빌더 | 타입드 빌더 | |
| workflow | 워크플로 | 워크플로우 | |
| naming strategy | 네이밍 전략 | 네이밍 규약, 명명 전략 | |
| fallback | 대체 | 폴백 | 동작을 말할 때는 "~로 넘어갑니다"로 씁니다. |
| cascade | 캐스케이드 | 연쇄 | 행을 저장하거나 삭제할 때 관계로 연결된 행도 함께 처리하는 동작입니다. 옵션 이름은 `cascade`로 씁니다. 기존 문서에서 이 동작을 가리키는 "cascade"와 "연쇄"도 같은 대상입니다. 그런 문장을 고칠 때는 캐스케이드로 바꿉니다. "연쇄 장애"는 다른 뜻이므로 그대로 둡니다. |
| owning side | 소유 측 | 주인 쪽, 오너 사이드 | 외래 키를 가진 쪽의 관계입니다. |
| inverse side | 역방향 측 | 반대편, 인버스 사이드 | |
| round trip | 라운드 트립 | 왕복 | 데이터베이스와 한 번 주고받는 일입니다. |
| batch | 배치 | | 배치 INSERT, 배치 UPDATE처럼 씁니다. 조건으로 여러 행을 고르는 `updateMany()`는 배치가 아닙니다. |
| multi-row INSERT | 다중 행 INSERT | multi-row INSERT | |
| bind parameter | 바인딩 파라미터 | 바인드 변수 | |
| hard delete | 하드 삭제 | 물리 삭제 | 소프트 삭제와 구분해야 할 때 씁니다. |
| tenant scope | 테넌트 범위 | 테넌트 스코프 | |
| full-text search | 전문 검색 | 풀텍스트 검색 | |
| single-valued relation | 단일 값 관계 | | ManyToOne과 OneToOne처럼 대상이 하나인 관계입니다. |
| write buffer | 쓰기 버퍼 | 버퍼 플러그인, WriteBuffer 플러그인, Write Buffer | `em.extend(bufferPlugin())`로 켜고 `em.buffer()`로 얻는 Unit of Work 기능입니다. 클래스나 API를 가리킬 때만 코드 이름 `WriteBuffer`를 씁니다. 문맥이 분명하면 "버퍼"로 줄입니다. |
| placeholder | 플레이스홀더 | 자리표시자 | |
| circuit breaker | 서킷 브레이커 | 회로 차단기 | |
| time window | 윈도 | 윈도우, 구간 | 일정한 길이의 시간 범위를 말합니다. |
| runner | 러너 | 실행기 | `MigrationRunner` 같은 이름은 그대로 씁니다. |
| query runner | 쿼리 러너 | | |
| replication | 복제 | 레플리케이션 | 복제된 서버는 레플리카입니다. |
| replication router | 복제 라우터 | 레플리케이션 라우터 | |
| exclusive lock, shared lock | 배타 잠금, 공유 잠금 | 배타 락, 공유 락 | |
| exclusive transaction | 배타 트랜잭션 | 배타적 트랜잭션 | SQLite에서 `BEGIN EXCLUSIVE`로 시작한 트랜잭션입니다. |
| type narrowing | 타입 좁히기 | 타입 내로잉 | |
| canonical type | 정규 타입 | 표준 타입 | |
| seed data | 시드 데이터 | | |
| alias | 별칭 | 앨리어스 | 코드의 `alias`는 그대로 씁니다. |
| subclass | 서브클래스 | 하위 클래스 | |
| subtype | 서브타입 | 하위 타입 | 행이 어느 서브클래스의 것인지 말할 때 씁니다. 클래스와 그 속성을 말할 때는 서브클래스를 씁니다. |
| concrete table | 구체 테이블 | 콘크리트 테이블 | TPC 전략의 테이블입니다. |
| polymorphic query | 다형성 쿼리 | | 처음 나올 때 원어를 붙입니다. |
| thunk | 썽크 | thunk | |
| derived table | 파생 테이블 | | |
| allowlist | 허용 목록 | 화이트리스트 | |
| topological sort | 위상 정렬 | | |
| deep clone | 깊은 복사 | 딥 클론 | |
| dirty tracking, dirty checking | 변경 추적 | 더티 트래킹, 더티 체킹 | 원어를 붙일 때는 dirty checking으로 씁니다. 엔티티 상태를 말할 때는 dirty를 그대로 씁니다. |
| Identity Map | Identity Map | 아이덴티티 맵, identity 캐시 | 쓰기 버퍼에서 같은 행을 다시 조회해도 같은 객체를 반환하게 하는 구조입니다. 영어 이름을 그대로 씁니다. |
| set operation | 집합 연산 | | |
| auto-increment | 자동 증가 | | 처음 나올 때 원어를 붙입니다. |
| cast | 캐스트 | | 값의 타입을 바꾸는 표기입니다. PostgreSQL의 `::type`과 TypeScript의 `as`가 그 예입니다. 처음 나올 때 원어를 붙입니다. |
| tracking table | 추적 테이블 | | 마이그레이션 실행 기록을 담는 테이블입니다. |
| side effect | 부수 효과 | 부작용, 사이드 이펙트 | |
| pessimistic locking, optimistic locking | 비관적 잠금, 낙관적 잠금 | 비관적 락, 낙관적 락 | |
| connection name | 연결 이름 | 커넥션 이름 | |
| cross-cutting concern | 횡단 관심사 | | 처음 나올 때 원어를 붙입니다. |
| phantom read | 팬텀 리드 | 유령 읽기 | 처음 나올 때 원어를 붙입니다. |
| infinite scroll | 무한 스크롤 | | |
| offset, cursor | 오프셋, 커서 | | |
| percentile | 백분위수 | 퍼센타일 | |
| audit | 감사 | 오딧 | 감사 로그, 감사 구독자처럼 씁니다. |
| slow query | 느린 쿼리 | 슬로우 쿼리 | 옵션 이름 `slowQueryMs`는 그대로 씁니다. |
| concrete subclass | 구체 서브클래스 | | |
| copy (`clone()`의 결과) | 복사본 | 복제본 | 복제본은 레플리카와 헷갈립니다. |
| Git repository | Git 저장소 | Git 리포지토리 | store를 가리키는 저장소와 구분하려고 항상 "Git"을 붙입니다. |
| event | 이벤트 | | |
| listener | 리스너 | 청취자 | |
| global listener | 전역 리스너 | global listener | |
| importer | 임포터 | 가져오기 도구 | 다른 형식의 스키마에서 엔티티 파일을 생성하던 도구입니다. 4.0에서 제거한 Prisma 스키마 임포터를 가리킬 때 씁니다. |
| introspection | 인트로스펙션 | 내부 검사 | 데이터베이스에서 스키마 정보를 조회하는 일입니다. `stingerloom introspect`는 그 결과로 엔티티 파일을 생성합니다. 동사는 "인트로스펙션합니다"로 씁니다. |
| created at | 생성 일시 | 생성 시각, 처음 넣은 시각 | |
| updated at | 수정 일시 | 수정 시각, 갱신 시각 | |
| deleted at | 삭제 일시 | 삭제 시각 | |
| timestamp | 타임스탬프 | 시각 값 | `@CreateTimestamp`, `@UpdateTimestamp` 같은 데코레이터가 기록하는 값을 통틀어 부를 때 씁니다. 특정 속성을 가리킬 때는 생성 일시, 수정 일시를 씁니다. |
| lazy proxy | 지연 로딩 프록시 | lazy proxy | 처음 나올 때 원어를 붙입니다. 문맥이 분명하면 "프록시"로 줄입니다. |
| join table | 조인 테이블 | 중간 테이블, 피벗 테이블, 정션 테이블 | ManyToMany 관계를 잇는 테이블입니다. |
| join column | 조인 컬럼 | 조인 열, FK 컬럼, 외래 키 컬럼 | 관계의 외래 키 값을 담는 컬럼입니다. 코드의 `joinColumn` / `joinColumns`가 이 컬럼을 가리킵니다. 이름과 옵션은 `@RelationColumn`으로 지정합니다. 기존 문서의 "외래 키 컬럼"도 같은 대상입니다. "외래 키 컬럼"이 든 문장을 고칠 때는 조인 컬럼으로 바꿉니다. |
| computed column | 계산 컬럼 | 계산된 컬럼 | `@ComputedColumn`이나 `t.computed()`로 선언한 컬럼입니다. 값은 데이터베이스가 다른 컬럼으로 계산합니다. `GENERATED ALWAYS AS` 절을 설명할 때는 생성 컬럼으로도 씁니다. |
| shared column | 공유 컬럼 | 공유 열 | 엔티티의 기본 키나 다른 관계의 키에도 속한 조인 컬럼입니다. 관계를 `null`로 지워도 값을 유지합니다. |
| escape (identifier) | 이스케이프 | escape 처리 | 식별자를 큰따옴표나 백틱으로 감싸는 일입니다. |
| escape hatch | 탈출구 | 비상구 | raw SQL로 내려가는 API를 말합니다. |
| canonical store | 기준 저장소 | canonical store | 데코레이터가 메타데이터를 처음 기록하는 저장소입니다. |
| public layer, tenant layer | public 레이어, 테넌트 레이어 | Public layer, tenant layer | 레이어드 메타데이터의 레이어입니다. |
| handler | 핸들러 | handler | |
| time zone | 타임존 | 시간대, 표준시간대 | 옵션 이름은 `timezone`으로 그대로 씁니다. |
| UTC offset | 오프셋 | 시차 | `"+09:00"` 같은 값입니다. 페이지네이션의 오프셋과는 문맥으로 구분합니다. |
| daylight saving time | 서머타임 | 일광 절약 시간 | |
| authentication plugin | 인증 플러그인 | 인증 방식 | MySQL의 `caching_sha2_password` 같은 로그인 방식입니다. ORM 플러그인(`StingerloomPlugin`)과 구분하려고 항상 "인증"을 붙입니다. |
| status variable | 상태 변수 | 스테이터스 변수 | MySQL에서 `SHOW STATUS`로 조회하는 서버 변수입니다. |
| public key | 공개 키 | 공개키, 퍼블릭 키 | RSA 공개 키처럼 씁니다. 옵션 이름 `serverPublicKey`는 그대로 씁니다. |
| peer dependency | peer 의존성 | 피어 의존성 | `package.json`의 `peerDependencies`에 선언한 패키지입니다. |
| security advisory | 보안 권고 | 보안 공지, 어드바이저리 | GitHub Advisory Database와 `pnpm audit`이 보고하는 취약점 항목입니다. 처음 나올 때 원어를 붙입니다. 문맥이 분명하면 "권고"로 줄입니다. advisory lock과는 다른 말입니다. |
| remote code execution | 원격 코드 실행 | RCE | |
| prototype pollution | 프로토타입 오염 | | 처음 나올 때 원어를 붙입니다. |
| vulnerability | 취약점 | 취약성 | |
| type declaration | 타입 선언 | 타입 정의 | `.d.ts` 파일에 담긴 선언입니다. |
| default import | default import | 기본 가져오기, 디폴트 임포트 | `import orm from "..."`처럼 이름 없이 받는 import입니다. |
| default export | default export | 기본 내보내기, 디폴트 익스포트 | 모듈이 `export default`로 내보내는 값입니다. default import가 받는 값입니다. |
| runtime | 런타임 | | 코드가 실제로 실행되는 단계입니다. 컴파일과 구분할 때 씁니다. 훅이 언제 실행되는지를 말하는 "실행 시점"과 걸린 시간을 말하는 "실행 시간"은 다른 말입니다. |

## 동작을 나타내는 말

| 영어 | 쓰는 말 | 쓰지 않는 말 |
|---|---|---|
| return | 반환합니다 | 돌려줍니다 |
| throw | 던집니다 | 발생시킵니다 |
| reject (Promise) | 거부합니다 | |
| insert | 삽입합니다 | 넣습니다 |
| update | 갱신합니다 | 업데이트합니다 |
| delete | 삭제합니다 | 지웁니다 |
| add | 추가합니다 | |
| revert (migration) | 되돌립니다 | 원복합니다 |
| replace | 교체합니다 | 통째로 바꿉니다 |
| substitute (an attacker swaps a key or value in transit) | 바꿔치기합니다 | |
| create (table, index) | 생성합니다 | |
| find, read | 조회합니다 | 읽어 옵니다, 가져옵니다 |
| save | 저장합니다 | |
| run, execute | 실행합니다 | 돌립니다 |
| call | 호출합니다 | 부릅니다 |
| ignore | 무시합니다 | |
| validate | 검증합니다 | |
| load (relation) | 로드합니다 | 불러옵니다 |
| skip | 건너뜁니다 | 스킵합니다 |
| fire (event) | 발생합니다 | 발화합니다, 트리거됩니다 |
| fire (hook) | 실행됩니다 | 발생합니다, 발화합니다, 트리거됩니다 |
