# 定期処理の実行履歴

毎時17分に、正常終了から168時間を過ぎた実行履歴を最大5,000件ずつ日別にまとめます。
対象は同じデータベースで実行ユーザー自身が記録した `cron.job_run_details` の成功分です。
Discord通知、抽選チェック、店舗マスター同期、停止済みのジョブも対象です。
失敗、実行中、日時の欠落や逆転、ジョブIDの欠落がある記録はそのまま残します。

日別集計には既存の `private.guerrilla_run_log_daily_v1` を使います。
ジョブ名と日本時間の開始日ごとに件数、最初の開始日時、最後の終了日時、合計実行時間を保存します。
登録を外したジョブや無名のジョブは `jobid:番号` として集計します。
集計後に個別のSQLや実行結果のメッセージは残りません。
集計に失敗した場合は、同じトランザクション内の削除も取り消します。

## 導入と確認

既存の `supabase/guerrilla_run_log_compaction_v1.sql` の適用後に
`supabase/cron_run_log_retention_v2.sql` を適用します。
従来の集計と毎時17分の登録は引き継ぎます。通知と監視の有効・無効は変えません。
既存の24時間保持設定ですでに日別集計された履歴は、7日間の設定に変更しても個別記録には戻りません。

初回に履歴が多い場合は、管理者が次のSQLを1回ずつ別トランザクションで実行できます。
各回の `compacted` が整理した件数です。5,000件未満になれば残りは次回の自動処理に任せられます。
同時実行などでロックされた記録も次回の処理対象です。

```sql
select private.guerrilla_compact_run_logs_v1();
```

```sql
select run_day, job_name, total_runs, total_duration_ms
from private.guerrilla_run_log_daily_v1
order by run_day desc, job_name;
```

## 影響範囲

抽選データ、応募履歴、店舗、商品、販売検知、通知キュー、通知の送信履歴は整理対象外です。
SupabaseのEdge FunctionやHTTPアクセスのログにも手を加えません。
以前のPush処理は、有効な購読先で送信待ち・再試行・期限切れの処理がある場合だけ送信関数を呼び出します。

`scripts/test_guerrilla_log_retention.sql` は隔離したPostgreSQLで検証します。外部への通知は送信しません。
