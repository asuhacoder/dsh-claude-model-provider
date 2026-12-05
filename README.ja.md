# DSH Claude Model Provider

[English](README.md) · 日本語 · [简体中文](README.zh.md)

DSHの履歴・ツール・権限を使いながら、改変しない公式Claude SDK/CLIで推論する非公式プラグインです。MITの既存実装を土台に、最新版DSHへの対応とアカウント管理を追加しました。

**実験版です。** 開発時の確認対象は DSH 0.2.2-rc.5、SDK 0.3.286、公式CLI 2.1.283、Node 24.14.0 です。テキスト応答、DSHツール往復、同一queryの維持を確認した記録は DSH 0.2.0-rc.2、macOS arm64 のものです。すべての受入条件が完了した製品とは扱っていません。[実装報告](IMPLEMENTATION_REPORT.md)で実測・未検証を区別しています。

```sh
dsh plugin --profile web add @asuha/dsh-claude-model-provider@next --ignore-scripts
claude auth login
```

npmの`next`タグは最後に公開した試験版を指します。現在のバージョンは `0.1.0-next.12` です。公開の記録は[リリース状況](RELEASE_STATUS.md)で確認できます。以前の固定バージョンのGitHub配布物からも導入できます。

```sh
dsh plugin --profile web add https://github.com/asuhacoder/dsh-claude-model-provider/releases/download/v0.1.0-next.4/asuha-dsh-claude-model-provider-0.1.0-next.4.tgz --ignore-scripts
```

DSHを再起動し、設定の「Claude Subscription」で既存の公式ログインを接続してください。CLIで登録する場合はDSH停止中に `dsh plugin --profile web exec dsh-claude-model-provider accounts add primary --extra-usage-off` を実行します。

ログインが切れたターンには、そのアカウントの「Start official login」が出ます。設定の「Claude Subscription」と `/claude-login アカウント名` も同じ操作です。開くのはページのリンクだけで、承認後のコードをその欄に貼ります。途中でやめるときは「Cancel」、失敗したあとは「Log in again」です。READY のアカウントは、新しいログインが確認されるまで動き続けます。別の Claude アカウントで承認しても、保存済みの資格情報は置き換わりません。DSH の再起動は要りません。同じプロファイルの headless 側が止まっていれば、そちらも READY に戻します。headless が動いているときは、止めてから `dsh plugin --profile headless exec dsh-claude-model-provider accounts verify <alias>` を実行します。`accounts add --login` は、これまでどおり DSH を止めたときだけ使えます。

`0.1.0-next.4` では、公式のモデル名・バージョン・説明・並び順を表示し、重複した既定モデルの行を削除しました。`0.1.0-next.3` の推論強度がないモデルへの対応も維持しています。

`--extra-usage-off`は追加使用量がOFFであることを本人が確認してから指定します。トークンを読み出したり、従量APIへ切り替えたりしません。DSHを再起動し、`Claude Subscription / Claude Opus 5.5`を選んでください。モデル名・バージョン・説明・並び順は公式モデル一覧に従います。保存済みのモデル一覧は6時間より古くなるとバックグラウンドで更新されるため、新しい公式モデルは「Verify connection」を押さなくても表示されます。更新に失敗したときは前回の一覧を使い続けます。一覧はインストール済みのClaude Codeから取得するため、Claude Codeがまだ提供していないモデルは表示されません。Claude Codeが`fable`のような別名でしか一覧に出さないモデルも、`claude-fable-5-2`のような実際のモデルIDで使えます。停止（SUSPENDED）になったアカウントは、停止が解除されると同じ更新でREADYに戻ります。旧 `default` の会話は引き続き使えますが、選択一覧の重複行は表示しません。導入だけでは既存のモデル設定やSubscription Pluginを変更しません。

## 表示言語

設定画面とログインカードは、英語と簡体字中国語に対応しています。表示は DSH の言語設定に従います。日本語に対応しているのは README だけです。DSH をそれ以外の言語で使う場合、画面は英語で表示されます。この README では、画面の項目名を英語の表示どおりに書いています。

## 動作

正常なセッションは同じアカウントに固定します。残量不明を0%や100%にはしません。履歴・system prompt・ツール集合が変わったらDSHの正本から再構築します。副作用の完了が不明なツールは勝手に再実行しません。

ローカル診断は`doctor --offline`、疎通は`doctor --live --extra-usage-off --budget-generations 1`です。実2アカウントの認証分離、独立環境での自動修復・自動公開、長期canaryは未検証です。これらを実施済みとは扱わず、`next`の試験版として提供します。公式SDKで動いたことと、あらゆる第三者向け配布が許諾されることは別です。[初回設定](BOOTSTRAP_CHECKLIST.md)、[利用条件](COMPLIANCE.md)、[英語版の詳細](README.md)を参照してください。

## next.5 の応答停止への修正

開発版では、Unicodeエスケープを含むツール引数の照合による停止と、誤ったツール名をSDKが拒否できるのに先に処理を打ち切る問題を修正しました。DSHへ渡す引数は変更せず、SDKの「存在しないツール」という拒否を確認した場合だけ継続します。実行された可能性がある呼び出しや、別の引数・名前・IDへの変更は引き続き拒否します。利用制限や設定した待機・生成上限を解除する修正ではありません。

`0.1.0-next.5` はローカルで検証した `0.1.0-next.4.local.2` の修正を試験版として配布するものです。ツール結果と権限・実行環境通知が同時に届いた場合、すべての完了記録と通知を含めて再構築します。結果の欠落や重複は拒否します。生成回数上限などのSDK終了理由も区別して表示します。

DSHへClaudeの履歴容量を伝え、要約要求の `maxTokens` に対応しました。既知のモデル系統は初回に保守的な200,000トークンを使用し、SDKが観測した容量へ更新します。出力上限到達時はSDK内部の自動継続を止め、次の処理をDSHへ返します。この途中終了では補助的なSDK呼び出しの利用量・料金を確定できないため、観測済みの本応答の利用量だけを報告します。

履歴再構築のサイズ上限は既定4 MiB（`maxReplayBytes`、最大64 MiB）です。履歴を黙って切り捨てません。これはモデルのトークン容量とは別のメモリ保護上限です。超えた場合はDSHの履歴を要約してから続行します。

既定値は、キュー待ち `queueTimeoutMs=120000`、割当後の要求期限 `requestTimeoutMs=600000`、SDKの生成回数 `maxGenerations=50` です。キュー待ちは生成の時間枠を消費しません。期限超過はユーザー中止と区別します。これらは保守的な運用既定値であり、測定した最適値ではありません。

## 長時間セッションの設定

`maxGenerations` はセッションが継続プロンプトを必要とするまでの最大SDKターン（ツール呼び出しラウンド）を制御します。既定の50は、コンピュータ使用プラグインや多くのツールアクションを必要とするシナリオには不十分な場合があります。プラグイン設定で調整できます:

```typescript
{
  maxGenerations: 200  // セッションあたり最大200ターン、範囲は1-1000
}
```

コンピュータ使用ワークフローでは100-500が一般的です。値が大きいほど暴走セッションのリスクが増すため、長時間タスクには明示的な継続プロンプトの使用を検討してください。Claude SDKは現在自動継続をサポートしていません。`CLAUDE_MAX_TURNS` に達した場合、ユーザーは継続メッセージを送信する必要があります。自動継続の実装は技術的には可能ですが、安全上のリスクがあるため保留しています。

特定のDSHセッションだけ上限を上げるには、`sessionMaxGenerationsFile`（既定 `''` で無効）にDSHセッションIDをキーとするJSONファイルの絶対パスを、`maxSessionGenerations`（1-1000、既定は `maxGenerations` と同じ値）にセッション単位で許す最大値を設定します。ファイルは新しいSDKクエリを始めるたびに読み直すため、DSHを再起動せずにエントリが反映されます。登録されたセッションは `min(entry.maxGenerations, maxSessionGenerations)` ターンで動きます。ファイルがない・読めない、JSONが不正、エントリが不正、未登録のセッションの場合は `maxGenerations` に戻ります。`debug` が有効なら戻った理由をログに出します。

```typescript
{
  maxGenerations: 200,
  maxSessionGenerations: 400,
  sessionMaxGenerationsFile: '/absolute/path/claude-session-max-generations.json'
}
// ファイル: { "session-1a2b...": { "maxGenerations": 400, "createdAt": "2026-11-30T05:40:00Z" } }
```

管理CLIの実行権限・リンク経由の起動を修正し、DSHプロセス外でも必要なJavaScript依存を解決できる配布形式にしました。インストール先・実行ディレクトリからDSHプロファイルを判定し、合成済み設定の保存先を使用します。別の場所から実行する場合は `--dsh-profile web`、明示する場合は `--state /absolute/private/state` を指定します。プロファイル解決に失敗したときは別の保存先へ勝手に切り替えません。`accounts list` に使用中の保存先が表示されます。

再検証用の `test:live:interruption` は、追加使用量OFFの確認が記録済みの `--state`、非公開の `--report` 保存先、`--live` を必要とします。独立した状態DBと副作用のないテストツールを使用します。実測した14回のモデル要求で、通知混在・要約・再起動・約281 KBの履歴・128トークン上限・生成回数上限からの継続が通過しました。長期連続運転、GUIの自動圧縮全経路、複数の実アカウントはこの試験の対象外です。

## next.2 の追加機能

DSH の設定に「Claude Subscription」が追加されます。公式ログインの接続、接続確認・解除、既定モデル、利用量、残量が不明な枠を確認できます。待機・キャンセル、出力前の利用枠エラーからの安全な切替、失敗した処理の利用量保存に対応しました。

短い実機試験で、履歴編集、指示・モデル変更、ツール拒否、キャンセル後の再開、プロセス再起動後の継続を確認しています。予測ルーターは観測専用です。実2アカウントの検証は未実施です。詳細は実装報告を参照してください。
