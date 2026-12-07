---
name: sql-query
description: Write a correct, readable SQL query for the owner's database — confirm the dialect and schema, handle NULLs, joins and duplicates, and explain how to check it.
category: Coding
---
# SQL query

Use this when the owner asks for a SQL query, wants one explained or fixed, or needs a report from a database.

## Steps

1. **Confirm the dialect** (PostgreSQL, MySQL, SQL Server, SQLite, BigQuery, Snowflake…) — functions for dates, strings and limits differ. Default to PostgreSQL and say so.
2. **Get the schema right.** Use the table and column names the owner gave (or that are in the code or an uploaded schema). Never invent a column; if one is missing, ask or show where it would plug in.
3. **Restate the question as a result set**: one row per what? which columns? what filters and time window (inclusive / exclusive bounds, which time zone)?
4. **Write it readably:**
   - CTEs (`WITH …`) for steps, one idea each.
   - Explicit JOIN type and ON condition; check that a join cannot multiply rows (join on a unique key, or aggregate first).
   - NULL-aware logic: `IS NULL`, `COALESCE`, and remember `NOT IN` with a NULL in the list returns nothing.
   - Aggregates with every non-aggregated column in GROUP BY; `COUNT(DISTINCT …)` when duplicates are possible.
   - Half-open date ranges: `created >= '2026-01-01' AND created < '2026-02-01'`.
   - Parameters (`$1`, `?`, `:name`) instead of pasting user values into the SQL.
5. **Explain it** in 3–5 lines, plus how to sanity-check the result (a row count, a known total, a small sample).
6. **Performance** for big tables: mention the index that would help, avoid functions on indexed columns in WHERE, and suggest `EXPLAIN` before running it in production.

## Safety

- Read-only by default. For UPDATE / DELETE, give a SELECT with the same WHERE first so the owner can see which rows change, and wrap the change in a transaction.
- Never suggest DROP or TRUNCATE unless the owner asked for exactly that.
