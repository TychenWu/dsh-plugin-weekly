# DSH 插件周榜（DSH Plugin Weekly)

DeepSeek Harness 社区插件排行榜，每周更新一次。

- **使用量榜**：按 npm 每周下载次数（周一 ~ 周日）排序，含 CI 与重复安装，只是热度近似值；npm 批量接口不支持 `@scope` 包，故 scoped 包暂不参与使用量榜。
- **Star 榜**：取 GitHub 搜索结果与 [awesome-dsh-plugin](https://awesome-dsh-plugin.com/) 收录清单（约 7400 条 / 7000 个仓库）的交集，按**仓库**计数，同一 monorepo 里的多个插件只算一次。
- **本周新增**：收录清单里最近 7 天有发布记录的插件。

榜单页可切换周次（◀ 上一周 / 下拉选周 / 下一周 ▶ / 本周）与任意日期范围（或一键 4 周 / 12 周 / 全部），每行带一句中文简介与近 12 周走势条。

`index.html` 是单文件页面，CSS、JS、数据全部内联，下载后双击即可离线查看。

## 数据来源

| 用途 | 来源 |
| --- | --- |
| 插件清单、分类、简介 | `https://awesome-dsh-plugin.com/index.json` |
| 使用量 | `https://api.npmjs.org/downloads`（npm 官方统计） |
| Star | GitHub Search API（`topic:dsh-plugin` 等） |

## 说明

Star 数是快照：GitHub 只提供当前值，历史周无法回填。使用量为下载次数近似热度，不代表真实活跃用户数。