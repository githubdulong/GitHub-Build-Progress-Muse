// Drizzle schema for this space.
//
// settings 是键值表：存 GitHub 令牌（key=github_token，沿用旧版不丢）、
// Codemagic 令牌（key=codemagic_token）、界面偏好（key=ui_prefs_v1）、
// 两平台最近一次成功缓存（key=builds_cache_*_v6，拉不到时兜底标 stale）
// 和项目图标解析缓存（key=project_icons_*_v1，图标字节存 ctx.blobs）。
// 令牌只存服务端、永不回传前端，只报末 4 位。

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
