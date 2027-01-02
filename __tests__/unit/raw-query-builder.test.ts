import { Conditions } from "../../src/core/Conditions";
import { RawQueryBuilderFactory } from "../../src/core/RawQueryBuilderFactory";
import { RawQueryBuilder } from "../../src/core/RawQueryBuilder";
import { OrmError } from "../../src/errors/OrmError";
import sql from "sql-template-tag";

describe("RawQueryBuilder", () => {
  describe("select", () => {
    it("SELECT * 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .build();

      expect(query.sql).toBe("SELECT * FROM users");
      expect(query.values).toEqual([]);
    });

    it("특정 컬럼들을 SELECT 해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["id", "name", "email"])
        .from("users")
        .build();

      expect(query.sql).toBe("SELECT id, name, email FROM users");
      expect(query.values).toEqual([]);
    });
  });

  describe("where", () => {
    it("단일 WHERE 조건으로 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .where([Conditions.equals("id", 1)])
        .build();

      expect(query.sql).toBe("SELECT * FROM users WHERE id = ?");
      expect(query.values).toEqual([1]);
    });

    it("다중 WHERE 조건으로 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .where([
          Conditions.equals("status", "active"),
          Conditions.gt("age", 18),
        ])
        .build();

      expect(query.sql).toBe(
        "SELECT * FROM users WHERE status = ? AND age > ?",
      );
      expect(query.values).toEqual(["active", 18]);
    });

    it("빈 WHERE 조건을 처리해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .where([])
        .build();

      expect(query.sql).toBe("SELECT * FROM users");
      expect(query.values).toEqual([]);
    });

    it("빈 where([]) 다음의 whereNull은 dangling AND가 아닌 WHERE를 열어야 함", () => {
      // Regression: where([]) used to mark hasWhereClause=true without
      // emitting a WHERE, so the next smart predicate produced
      // "... FROM users AND deleted_at IS NULL" (syntax error).
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .where([])
        .whereNull("deleted_at")
        .build();

      expect(query.sql).toBe("SELECT * FROM users WHERE deleted_at IS NULL");
      expect(query.values).toEqual([]);
    });

    it("빈 where([]) 다음의 whereIn은 WHERE를 열어야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .where([])
        .whereIn("id", [1, 2])
        .build();

      expect(query.sql).toBe("SELECT * FROM users WHERE id IN (?, ?)");
      expect(query.values).toEqual([1, 2]);
    });
  });

  describe("orderBy", () => {
    it("단일 ORDER BY 절로 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .orderBy([{ column: "created_at", direction: "DESC" }])
        .build();

      expect(query.sql).toBe("SELECT * FROM users ORDER BY created_at DESC");
      expect(query.values).toEqual([]);
    });

    it("다중 ORDER BY 절로 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .orderBy([
          { column: "age", direction: "DESC" },
          { column: "name", direction: "ASC" },
        ])
        .build();

      expect(query.sql).toBe("SELECT * FROM users ORDER BY age DESC, name ASC");
      expect(query.values).toEqual([]);
    });
  });

  describe("limit", () => {
    it("단순 LIMIT 절로 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .limit(10)
        .build();

      expect(query.sql).toBe("SELECT * FROM users LIMIT ?");
      expect(query.values).toEqual([10]);
    });

    it("OFFSET과 LIMIT이 포함된 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select("*")
        .from("users")
        .limit([5, 10])
        .build();

      expect(query.sql).toBe("SELECT * FROM users LIMIT ?, ?");
      expect(query.values).toEqual([5, 10]);
    });
  });

  describe("join", () => {
    it("INNER JOIN이 포함된 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["u.id", "u.name", "p.title"])
        .from("users", "u")
        .join("INNER", "posts", "p", Conditions.equals("u.id", "p.user_id"))
        .build();

      expect(query.sql).toBe(
        "SELECT u.id, u.name, p.title FROM users AS u INNER JOIN posts AS p ON u.id = ?",
      );
      expect(query.values).toEqual(["p.user_id"]);
    });

    it("다중 JOIN이 포함된 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["u.id", "u.name", "p.title", "c.content"])
        .from("users", "u")
        .join("LEFT", "posts", "p", Conditions.equals("u.id", "p.user_id"))
        .join("LEFT", "comments", "c", Conditions.equals("p.id", "c.post_id"))
        .build();

      expect(query.sql).toBe(
        "SELECT u.id, u.name, p.title, c.content " +
          "FROM users AS u " +
          "LEFT JOIN posts AS p ON u.id = ? " +
          "LEFT JOIN comments AS c ON p.id = ?",
      );
      expect(query.values).toEqual(["p.user_id", "c.post_id"]);
    });
  });

  describe("Conditions", () => {
    it("equals 조건을 생성해야 함", () => {
      const condition = Conditions.equals("name", "John");
      expect(condition.sql).toBe("name = ?");
      expect(condition.values).toEqual(["John"]);
    });

    it("IN 조건을 생성해야 함", () => {
      const condition = Conditions.in("status", ["active", "pending"]);
      expect(condition.sql).toBe("status IN (?, ?)");
      expect(condition.values).toEqual(["active", "pending"]);
    });

    it("LIKE 조건을 생성해야 함", () => {
      const condition = Conditions.like("email", "%@example.com");
      expect(condition.sql).toBe("email LIKE ?");
      expect(condition.values).toEqual(["%@example.com"]);
    });

    it("BETWEEN 조건을 생성해야 함", () => {
      const condition = Conditions.between("age", 18, 30);
      expect(condition.sql).toBe("age BETWEEN ? AND ?");
      expect(condition.values).toEqual([18, 30]);
    });

    it("OR 조건을 생성해야 함", () => {
      const condition = Conditions.or([
        Conditions.equals("status", "active"),
        Conditions.equals("status", "pending"),
      ]);
      expect(condition.sql).toBe("(status = ? OR status = ?)");
      expect(condition.values).toEqual(["active", "pending"]);
    });

    it("복잡한 AND/OR 조건을 생성해야 함", () => {
      const condition = Conditions.and([
        Conditions.equals("type", "user"),
        Conditions.or([
          Conditions.gte("age", 18),
          Conditions.equals("verified", true),
        ]),
      ]);
      expect(condition.sql).toBe("(type = ? AND (age >= ? OR verified = ?))");
      expect(condition.values).toEqual(["user", 18, true]);
    });
  });

  describe("복잡한 쿼리", () => {
    it("다중 조건과 조인이 포함된 복잡한 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["u.id", "u.name", "p.title"])
        .from("users", "u")
        .join("LEFT", "posts", "p", Conditions.equals("u.id", "p.user_id"))
        .where([
          Conditions.and([
            Conditions.gte("u.created_at", new Date("2024-01-01")),
            Conditions.or([
              Conditions.like("u.email", "%@example.com"),
              Conditions.like("u.email", "%@test.com"),
            ]),
          ]),
        ])
        .groupBy(["u.id", "u.name"])
        .having([Conditions.gt("COUNT(p.id)", 5)])
        .orderBy([{ column: "u.created_at", direction: "DESC" }])
        .limit([0, 10])
        .build();

      expect(query.sql).toContain("SELECT u.id, u.name, p.title");
      expect(query.sql).toContain("FROM users AS u");
      expect(query.sql).toContain("LEFT JOIN posts AS p ON u.id = ?");
      expect(query.sql).toContain("WHERE");
      expect(query.sql).toContain("GROUP BY u.id, u.name");
      expect(query.sql).toContain("HAVING COUNT(p.id) > ?");
      expect(query.sql).toContain("ORDER BY u.created_at DESC");
      expect(query.sql).toContain("LIMIT ?, ?");
    });
  });

  describe("데이터베이스별 LIMIT 구문", () => {
    it("MySQL LIMIT 구문을 올바르게 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .setDatabaseType("mysql")
        .select("*")
        .from("users")
        .limit([10, 5])
        .build();

      expect(query.sql).toBe("SELECT * FROM users LIMIT ?, ?");
      expect(query.values).toEqual([10, 5]);
    });

    it("PostgreSQL LIMIT 구문을 올바르게 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .setDatabaseType("postgresql")
        .select("*")
        .from("users")
        .limit([10, 5])
        .build();

      expect(query.sql).toBe("SELECT * FROM users LIMIT ? OFFSET ?");
      expect(query.values).toEqual([5, 10]);
    });
  });

  describe("GROUP BY와 HAVING 절", () => {
    it("GROUP BY와 HAVING 절이 포함된 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select([
          "department",
          Conditions.count("id").sql + " as employee_count",
          Conditions.avg("salary").sql + " as avg_salary",
        ])
        .from("employees")
        .groupBy(["department"])
        .having([
          Conditions.gt(Conditions.count("id"), 5),
          Conditions.gt(Conditions.avg("salary"), 50000),
        ])
        .build();

      expect(query.sql).toBe(
        "SELECT department, COUNT(id) as employee_count, AVG(salary) as avg_salary " +
          "FROM employees " +
          "GROUP BY department " +
          "HAVING COUNT(id) > ? AND AVG(salary) > ?",
      );
      expect(query.values).toEqual([5, 50000]);
    });

    it("집계 함수를 포함한 복잡한 쿼리를 생성해야 함", () => {
      const query = RawQueryBuilderFactory.create()
        .select([
          "u.department",
          "p.year",
          Conditions.sum("p.amount").sql + " as total_amount",
          Conditions.count("u.id").sql + " as user_count",
        ])
        .from("users", "u")
        .join("LEFT", "payments", "p", Conditions.equals("u.id", "p.user_id"))
        .where([Conditions.equals("p.status", "completed")])
        .groupBy(["u.department", "p.year"])
        .having([Conditions.gt(Conditions.sum("p.amount"), 1000000)])
        .orderBy([{ column: "total_amount", direction: "DESC" }])
        .build();

      const expectedSql = [
        "SELECT u.department, p.year, SUM(p.amount) as total_amount, COUNT(u.id) as user_count",
        "FROM users AS u",
        "LEFT JOIN payments AS p ON u.id = ?",
        "WHERE p.status = ?",
        "GROUP BY u.department, p.year",
        "HAVING SUM(p.amount) > ?",
        "ORDER BY total_amount DESC",
      ].join(" ");

      expect(query.sql).toBe(expectedSql);
      expect(query.values).toEqual(["p.user_id", "completed", 1000000]);
    });
  });

  describe("서브쿼리", () => {
    it("FROM 절에 서브쿼리를 포함한 쿼리를 생성해야 함", () => {
      const subquery = RawQueryBuilderFactory.subquery()
        .select(["department", Conditions.count("id").sql + " as emp_count"])
        .from("employees")
        .groupBy(["department"])
        .having([Conditions.gt(Conditions.count("id"), 5)])
        .as("d"); // 여기서 바로 'd'를 별칭으로 사용

      const query = RawQueryBuilderFactory.create()
        .select(["d.department", "d.emp_count"])
        .from(subquery.sql) // 별칭이 이미 포함되어 있으므로 from에서는 별칭 생략
        .where([Conditions.gt("d.emp_count", 10)])
        .orderBy([{ column: "d.emp_count", direction: "DESC" }])
        .build();

      const expectedSql = [
        "SELECT d.department, d.emp_count",
        "FROM (SELECT department, COUNT(id) as emp_count",
        "FROM employees",
        "GROUP BY department",
        "HAVING COUNT(id) > ?) AS d",
        "WHERE d.emp_count > ?",
        "ORDER BY d.emp_count DESC",
      ].join(" ");

      expect(query.sql).toBe(expectedSql);
      expect(query.values).toEqual([10]);
    });

    it("EXISTS를 사용한 서브쿼리를 생성해야 함", () => {
      const subquery = RawQueryBuilderFactory.subquery()
        .select(["1"])
        .from("orders")
        .where([
          Conditions.compareColumns("customer_id", "=", "c.id"),
          Conditions.gt("total_amount", 1000),
        ])
        .asExists();

      const query = RawQueryBuilderFactory.create()
        .select(["c.name", "c.email"])
        .from("customers", "c")
        .where([Conditions.exists(subquery)])
        .build();

      const expectedSql = [
        "SELECT c.name, c.email",
        "FROM customers AS c",
        "WHERE EXISTS (SELECT 1",
        "FROM orders",
        "WHERE customer_id = c.id AND total_amount > ?)",
      ].join(" ");

      expect(query.sql).toBe(expectedSql);
      expect(query.values).toEqual([1000]);
    });

    it("복잡한 중첩 서브쿼리를 생성해야 함", () => {
      const avgSalarySubquery = RawQueryBuilderFactory.subquery()
        .select([Conditions.avg("salary").sql])
        .from("employees")
        .asInQuery();

      const deptWithHighPaidSubquery = RawQueryBuilderFactory.subquery()
        .select(["department_id"])
        .from("employees")
        .where([Conditions.gt("salary", avgSalarySubquery)])
        .groupBy(["department_id"])
        .as("hpd"); // 여기서 바로 'hpd'를 별칭으로 사용

      const query = RawQueryBuilderFactory.create()
        .select(["d.name", "d.location"])
        .from("departments", "d")
        .join(
          "INNER",
          deptWithHighPaidSubquery.sql,
          "hpd",
          Conditions.compareColumns("d.id", "=", "hpd.department_id"),
        )
        .build();

      const expectedSql = [
        "SELECT d.name, d.location",
        "FROM departments AS d",
        "INNER JOIN (SELECT department_id",
        "FROM employees",
        "WHERE salary > (SELECT AVG(salary)",
        "FROM employees)",
        "GROUP BY department_id) AS hpd",
        "ON d.id = hpd.department_id",
      ].join(" ");

      expect(query.sql).toBe(expectedSql);
    });
  });

  describe("select([]) empty array", () => {
    it("should throw OrmError for empty column array", () => {
      expect(() => {
        RawQueryBuilderFactory.create().select([]);
      }).toThrow(OrmError);
    });

    it("should include helpful message", () => {
      expect(() => {
        RawQueryBuilderFactory.create().select([]);
      }).toThrow("select() requires at least one column");
    });
  });

  describe("the WHERE clause", () => {
    const users = () => RawQueryBuilderFactory.create().select("*").from("users");

    it.each(["andWhere", "orWhere"] as const)("%s() opens it after an empty where()", (method) => {
      const query = users().where([])[method](sql`a = ${1}`).andWhere(sql`b = ${2}`).whereNull("c").build();
      expect(query.sql).toBe("SELECT * FROM users WHERE a = ? AND b = ? AND c IS NULL");
      expect(query.values).toEqual([1, 2]);
    });

    it("a condition after a join and an empty where() is not part of the ON clause", () => {
      const query = users().leftJoin("posts", "p", sql`p.user_id = users.id`).where([]).andWhere(sql`p.id = ${1}`).build();
      expect(query.sql).toBe("SELECT * FROM users LEFT JOIN posts AS p ON p.user_id = users.id WHERE p.id = ?");
    });

    it("andWhere() without where() goes on with the clause before it", () => {
      const query = users().leftJoin("posts", "p", sql`p.user_id = users.id`).andWhere(sql`p.id = ${1}`).build();
      expect(query.sql).toBe("SELECT * FROM users LEFT JOIN posts AS p ON p.user_id = users.id AND p.id = ?");
    });

    it.each([
      ["union", "UNION"],
      ["unionAll", "UNION ALL"],
      ["intersect", "INTERSECT"],
      ["except", "EXCEPT"],
    ] as const)("the query after %s() has its own", (method, keyword) => {
      const query = users().whereNull("a")[method]().select("*").from("admins").whereIn("b", [1]).whereNotNull("c").build();
      expect(query.sql).toBe(
        `SELECT * FROM users WHERE a IS NULL ${keyword} SELECT * FROM admins WHERE b IN (?) AND c IS NOT NULL`,
      );
    });
  });

  describe("UNION / INTERSECT / EXCEPT", () => {
    it("should generate UNION query", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["name"]).from("active_users")
        .union()
        .select(["name"]).from("archived_users")
        .build();

      expect(query.sql).toBe(
        "SELECT name FROM active_users UNION SELECT name FROM archived_users",
      );
    });

    it("should generate UNION ALL query", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["id"]).from("table_a")
        .unionAll()
        .select(["id"]).from("table_b")
        .build();

      expect(query.sql).toBe(
        "SELECT id FROM table_a UNION ALL SELECT id FROM table_b",
      );
    });

    it("should generate INTERSECT query", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["email"]).from("subscribers")
        .intersect()
        .select(["email"]).from("customers")
        .build();

      expect(query.sql).toBe(
        "SELECT email FROM subscribers INTERSECT SELECT email FROM customers",
      );
    });

    it("should generate EXCEPT query", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["id"]).from("all_users")
        .except()
        .select(["id"]).from("banned_users")
        .build();

      expect(query.sql).toBe(
        "SELECT id FROM all_users EXCEPT SELECT id FROM banned_users",
      );
    });

    it("should support UNION with ORDER BY at the end", () => {
      const query = RawQueryBuilderFactory.create()
        .select(["name", "email"]).from("users_a")
        .union()
        .select(["name", "email"]).from("users_b")
        .orderBy([{ column: "name", direction: "ASC" }])
        .build();

      expect(query.sql).toBe(
        "SELECT name, email FROM users_a UNION SELECT name, email FROM users_b ORDER BY name ASC",
      );
    });
  });

  describe("DISTINCT", () => {
    it("should generate SELECT DISTINCT query", () => {
      const query = RawQueryBuilderFactory.create()
        .selectDistinct(["category", "brand"])
        .from("products")
        .build();

      expect(query.sql).toBe("SELECT DISTINCT category, brand FROM products");
    });

    it("should throw OrmError for empty selectDistinct", () => {
      expect(() => {
        RawQueryBuilderFactory.create().selectDistinct([]);
      }).toThrow(OrmError);
    });

    it("should generate SELECT DISTINCT ON query", () => {
      const query = RawQueryBuilderFactory.create()
        .setDatabaseType("postgresql")
        .selectDistinctOn(["customer_id"], "*")
        .from("orders")
        .orderBy([{ column: "customer_id", direction: "ASC" }])
        .build();

      expect(query.sql).toBe(
        "SELECT DISTINCT ON (customer_id) * FROM orders ORDER BY customer_id ASC",
      );
    });

    it("should generate DISTINCT ON with specific columns", () => {
      const query = RawQueryBuilderFactory.create()
        .setDatabaseType("postgresql")
        .selectDistinctOn(["customer_id"], ["customer_id", "total", "created_at"])
        .from("orders")
        .build();

      expect(query.sql).toBe(
        "SELECT DISTINCT ON (customer_id) customer_id, total, created_at FROM orders",
      );
    });

    it("should throw for empty DISTINCT ON columns", () => {
      expect(() => {
        RawQueryBuilderFactory.create().setDatabaseType("postgresql").selectDistinctOn([], "*");
      }).toThrow(OrmError);
    });

    it("should throw for non-PostgreSQL dialect", () => {
      expect(() => {
        RawQueryBuilderFactory.create().setDatabaseType("mysql").selectDistinctOn(["id"], "*");
      }).toThrow(OrmError);
    });
  });

  describe("CTE (WITH clause)", () => {
    it("should generate WITH clause using callback", () => {
      const query = RawQueryBuilderFactory.create()
        .with("active", (qb) => qb.select(["id", "name"]).from("users").where([Conditions.equals("active", true)]))
        .select("*")
        .from("active")
        .build();

      expect(query.sql).toBe(
        "WITH active AS (SELECT id, name FROM users WHERE active = ?) SELECT * FROM active",
      );
      expect(query.values).toEqual([true]);
    });

    it("should generate WITH RECURSIVE clause", () => {
      const query = RawQueryBuilderFactory.create()
        .withRecursive("tree", (qb) =>
          qb.select(["id", "name", "parent_id"]).from("categories").where([Conditions.isNull("parent_id")]),
        )
        .select("*")
        .from("tree")
        .build();

      expect(query.sql).toBe(
        "WITH RECURSIVE tree AS (SELECT id, name, parent_id FROM categories WHERE parent_id IS NULL) SELECT * FROM tree",
      );
    });

    // Recursive CTE body composed via the builder rather than a raw
    // sql`SELECT … UNION ALL SELECT …` literal. Confirms that the
    // seed/step pattern users typically hand-write *can* be expressed
    // through the callback-based API end-to-end.
    it("should generate WITH RECURSIVE with seed UNION ALL step body", () => {
      const query = RawQueryBuilderFactory.create()
        .withRecursive("tree", (qb) =>
          qb
            .select(["id", "parent_id", "0 AS depth"])
            .from("issue")
            .where([Conditions.equals("id", 1)])
            .unionAll()
            .selectFragments([
              sql`c.id`,
              sql`c.parent_id`,
              sql`t.depth + 1`,
            ])
            .from("issue", "c")
            .innerJoin("tree", "t", sql`c.parent_id = t.id`)
            .where([sql`t.depth < ${10}`]),
        )
        .select("*")
        .from("tree")
        .build();

      expect(query.sql).toBe(
        "WITH RECURSIVE tree AS (" +
          "SELECT id, parent_id, 0 AS depth FROM issue WHERE id = ? " +
          "UNION ALL " +
          "SELECT c.id, c.parent_id, t.depth + 1 FROM issue AS c " +
          "INNER JOIN tree AS t ON c.parent_id = t.id " +
          "WHERE t.depth < ?" +
          ") SELECT * FROM tree",
      );
      expect(query.values).toEqual([1, 10]);
    });
  });

  describe("Window Functions", () => {
    it("should generate window function query", () => {
      const query = RawQueryBuilderFactory.create()
        .selectWithWindow([
          "name",
          "salary",
          { expr: "ROW_NUMBER()", over: { partitionBy: "department", orderBy: "salary DESC" }, alias: "rank" },
        ])
        .from("employees")
        .build();

      expect(query.sql).toBe(
        "SELECT `name`, `salary`, ROW_NUMBER() OVER (PARTITION BY `department` ORDER BY `salary` DESC) AS `rank` FROM employees",
      );
    });

    it("should support window function with only ORDER BY", () => {
      const query = RawQueryBuilderFactory.create()
        .selectWithWindow([
          "id",
          { expr: "SUM(amount)", over: { orderBy: "created_at" }, alias: "running_total" },
        ])
        .from("transactions")
        .build();

      expect(query.sql).toBe(
        "SELECT `id`, SUM(amount) OVER (ORDER BY `created_at`) AS `running_total` FROM transactions",
      );
    });

    it("should support window function with only PARTITION BY", () => {
      const query = RawQueryBuilderFactory.create()
        .selectWithWindow([
          "department",
          { expr: "AVG(salary)", over: { partitionBy: "department" }, alias: "dept_avg" },
        ])
        .from("employees")
        .build();

      expect(query.sql).toBe(
        "SELECT `department`, AVG(salary) OVER (PARTITION BY `department`) AS `dept_avg` FROM employees",
      );
    });
  });
});
