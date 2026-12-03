[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int] $Port = 3087,
    [ValidateRange(1, 65535)][int] $FixturePort = 8149,
    [ValidateSet('trial', 'dialogue', 'memory')][string[]] $Features = @('trial', 'dialogue', 'memory'),
    [string] $DshCommand,
    [string] $HarnessHome,
    [string] $ReaderUrl = 'http://127.0.0.1:8000',
    [switch] $WithoutFixture,
    [switch] $ScriptedModel,
    [switch] $UseDesktopLogin
)

$ErrorActionPreference = 'Stop'
$groupChatRoot = $PSScriptRoot
$repository = (Resolve-Path -LiteralPath (Join-Path $groupChatRoot '../..')).Path
$groupChatData = Join-Path $repository 'local-data/dsh-group-chat'
New-Item -ItemType Directory -Path $groupChatData -Force | Out-Null

if (-not $DshCommand) {
    $installedDsh = Get-Command dsh -ErrorAction SilentlyContinue
    if ($installedDsh) { $DshCommand = $installedDsh.Source }
    else {
        $DshCommand = Join-Path $env:USERPROFILE 'AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
    }
}
if (-not (Test-Path -LiteralPath $DshCommand -PathType Leaf)) { throw '找不到 DSH CLI，请使用 -DshCommand 指定。' }

if ($UseDesktopLogin -and $ScriptedModel) { throw '-UseDesktopLogin 和 -ScriptedModel 需要分开使用。' }
$desktopCredentials = Join-Path $env:USERPROFILE '.dsh/.credentials.yaml'
if ($UseDesktopLogin -and -not (Test-Path -LiteralPath $desktopCredentials -PathType Leaf)) {
    throw '未找到 DSH 桌面登录记录，请先在 DSH 桌面版登录 DeepSeek 账号。'
}

& node (Join-Path $groupChatRoot 'build.mjs')
if ($LASTEXITCODE -ne 0) { throw "群聊插件构建失败，退出码 $LASTEXITCODE。" }

$pluginEntries = @('host') + @($Features | Select-Object -Unique)
$patchLines = @('- insert:')
foreach ($pluginEntry in $pluginEntries) {
    $pluginPath = Join-Path $groupChatRoot "dist/${pluginEntry}.js"
    if (-not (Test-Path -LiteralPath $pluginPath -PathType Leaf)) { throw "找不到插件文件 $pluginPath" }
    $encodedPath = ConvertTo-Json -InputObject $pluginPath -Compress
    $patchLines += "    - id: wechat-group-chat-$pluginEntry"
    $patchLines += "      name: $encodedPath"
}
if ($ScriptedModel) {
    $scriptedAdapter = ConvertTo-Json -InputObject (Join-Path $groupChatRoot 'test/scripted-model.mjs') -Compress
    $patchLines += @('    - id: wechat-group-chat-scripted-model', "      name: $scriptedAdapter")
}
if ($UseDesktopLogin) {
    $credentialPath = ConvertTo-Json -InputObject $desktopCredentials -Compress
    $patchLines += @('- id: credentials', '  config:', "    path: $credentialPath")
}
$scratchParent = Join-Path $groupChatData 'native'
$scratchName = 'debug-' + [Guid]::NewGuid().ToString('N')
$scratchDirectory = Join-Path $scratchParent $scratchName
New-Item -ItemType Directory -Path $scratchDirectory -Force | Out-Null
$sessionRoot = ConvertTo-Json -InputObject (Join-Path $scratchDirectory 'sessions') -Compress
$attachmentHome = ConvertTo-Json -InputObject $scratchDirectory -Compress
$patchLines += @(
    '- id: session-log-deepseek',
    '  config:',
    '    enabled: false',
    '- id: session-persistence-jsonl',
    '  config:',
    "    root: $sessionRoot",
    '- id: attachment-local',
    '  config:',
    "    dshHome: $attachmentHome"
)
$patchPath = Join-Path $scratchDirectory 'group-chat.patch.yml'
[IO.File]::WriteAllLines($patchPath, [string[]] $patchLines, [Text.UTF8Encoding]::new($false))

$previousHarnessHome = $env:DSH_HOME
$previousGroupChatData = $env:WECHAT_DSH_DATA_DIR
$previousReaderUrl = $env:WECHAT_DSH_READER_URL
$previousFixtureUrl = $env:WECHAT_DSH_FIXTURE_URL
$previousProvider = $env:DSH_GROUP_CHAT_PROVIDER
$previousModel = $env:DSH_GROUP_CHAT_MODEL
$fixtureProcess = $null
try {
    if (-not $HarnessHome) {
        $homeFolder = if ($ScriptedModel) { 'scripted/harness' } else { 'harness' }
        $HarnessHome = Join-Path $groupChatData $homeFolder
    }
    $env:DSH_HOME = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($HarnessHome)
    $env:WECHAT_DSH_DATA_DIR = $groupChatData
    $env:WECHAT_DSH_READER_URL = $ReaderUrl
    $env:WECHAT_DSH_FIXTURE_URL = "http://127.0.0.1:$FixturePort"
    if ($ScriptedModel) {
        $env:WECHAT_DSH_DATA_DIR = Join-Path $groupChatData 'scripted'
        $env:DSH_GROUP_CHAT_PROVIDER = 'group-chat-fixture'
        $env:DSH_GROUP_CHAT_MODEL = 'scripted'
    }
    elseif ($UseDesktopLogin) {
        $env:DSH_GROUP_CHAT_PROVIDER = 'deepseek-account'
        $env:DSH_GROUP_CHAT_MODEL = 'deepseek-flash'
    }
    if (-not $WithoutFixture) {
        $fixtureStatus = "$env:WECHAT_DSH_FIXTURE_URL/api/reader/local-accounts"
        try { $fixtureAccount = Invoke-RestMethod -Uri $fixtureStatus -TimeoutSec 2 }
        catch { $fixtureAccount = $null }
        if ($fixtureAccount -and $fixtureAccount.selected.wechat_id -ne 'fixture-account') {
            throw "端口 $FixturePort 上的服务不是合成群服务，请换一个 -FixturePort。"
        }
        if (-not $fixtureAccount) {
            $fixturePython = Join-Path $repository '.venv/Scripts/python.exe'
            if (-not (Test-Path -LiteralPath $fixturePython -PathType Leaf)) { throw '缺少项目的 .venv/Scripts/python.exe。' }
            $fixtureScript = Join-Path $groupChatRoot 'fixture.py'
            $fixtureArguments = @('-B', ('"' + $fixtureScript + '"'), '--port', "$FixturePort", '--temp-root', ('"' + $groupChatData + '"'))
            $fixtureStart = @{
                FilePath = $fixturePython
                ArgumentList = $fixtureArguments
                WorkingDirectory = $repository
                WindowStyle = 'Hidden'
                PassThru = $true
                RedirectStandardOutput = (Join-Path $groupChatData "fixture-$FixturePort.stdout.log")
                RedirectStandardError = (Join-Path $groupChatData "fixture-$FixturePort.stderr.log")
            }
            $fixtureProcess = Start-Process @fixtureStart
            $fixtureDeadline = [DateTime]::UtcNow.AddSeconds(15)
            while (-not $fixtureAccount -and [DateTime]::UtcNow -lt $fixtureDeadline) {
                if ($fixtureProcess.HasExited) { throw "合成群服务未能启动，参见 $($fixtureStart.RedirectStandardError)" }
                try { $fixtureAccount = Invoke-RestMethod -Uri $fixtureStatus -TimeoutSec 1 }
                catch { Start-Sleep -Milliseconds 200 }
            }
            if ($fixtureAccount.selected.wechat_id -ne 'fixture-account') { throw "未能确认合成群服务，参见 $($fixtureStart.RedirectStandardError)" }
        }
    }
    Write-Host "群聊验证页 http://127.0.0.1:$Port/group-chat/$($Features[0])"
    & $DshCommand web --patch $patchPath --host 127.0.0.1 --port $Port --no-open
    if ($LASTEXITCODE -ne 0) { throw "DSH 启动失败，退出码 $LASTEXITCODE。" }
}
finally {
    if ($null -ne $fixtureProcess -and -not $fixtureProcess.HasExited) {
        Stop-Process -Id $fixtureProcess.Id -ErrorAction SilentlyContinue
    }
    $env:DSH_HOME = $previousHarnessHome
    $env:WECHAT_DSH_DATA_DIR = $previousGroupChatData
    $env:WECHAT_DSH_READER_URL = $previousReaderUrl
    $env:WECHAT_DSH_FIXTURE_URL = $previousFixtureUrl
    $env:DSH_GROUP_CHAT_PROVIDER = $previousProvider
    $env:DSH_GROUP_CHAT_MODEL = $previousModel
    $scratchItem = Get-Item -LiteralPath $scratchDirectory -ErrorAction SilentlyContinue
    if ($scratchItem) {
        $resolvedParent = (Resolve-Path -LiteralPath $scratchParent).Path
        $resolvedScratch = (Resolve-Path -LiteralPath $scratchDirectory).Path
        if ((Split-Path -Parent $resolvedScratch) -eq $resolvedParent -and
            (Split-Path -Leaf $resolvedScratch) -eq $scratchName -and
            ($scratchItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
            Remove-Item -LiteralPath $resolvedScratch -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
