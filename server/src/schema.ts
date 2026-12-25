// Drizzle schema for this space.
//
// settings 是键值表：存 GitHub 只读令牌（key=github_token，只存服务端、
// 永不回传前端）和最近一次成功的 builds 缓存（key=builds_cache，
// GitHub 限流/拉不到时兜底显示并标 stale）。

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
