# Run with Windows PowerShell 5.1 or PowerShell 7. Uses an isolated fixture only.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '../scripts/windows-diagnostics.ps1'
. $script -LibraryOnly
function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
Assert ((Get-ConfigComparisonPath '\\?\D:\workspace\.codex\config.toml') -eq (Get-ConfigComparisonPath 'D:\workspace\.codex\config.toml')) 'An extended drive path must match CODEX_HOME.'
Assert ((Get-ConfigComparisonPath '\\?\UNC\server\share\.codex\config.toml') -eq (Get-ConfigComparisonPath '\\server\share\.codex\config.toml')) 'An extended UNC path must retain its server and share.'
Assert ((Get-ConfigComparisonPath '\\?\D:\other\.codex\config.toml') -ne (Get-ConfigComparisonPath 'D:\workspace\.codex\config.toml')) 'A different directory must still trigger a warning.'
Assert ((Get-ConfigComparisonPath '\\?\D:\workspace\.codex\work.config.toml') -ne (Get-ConfigComparisonPath 'D:\workspace\.codex\config.toml')) 'A separate profile is not the default configuration.'

$definitions = @(Get-ProxyDefinitions "# HTTP_PROXY=ignored`r`nexport HTTPS_PROXY='http://127.0.0.1:7890'`r`nAPI_KEY=fixture-secret`r`nno_proxy=*`r`nHTTPS_PROXY=duplicate")
Assert ($definitions.Count -eq 3) 'Proxy parsing must exclude comments and credentials, preserving duplicate definitions.'
Assert ($definitions[0].name -eq 'HTTPS_PROXY') 'Expected normalized name.'
Assert ((Get-LoopbackPort "'http://127.0.0.1:7890'") -eq 7890) 'Quoted local proxy should be detected.'
Assert ($null -eq (Get-LoopbackPort 'http://user:password@example.com:7890')) 'Remote credentials must not be exposed or probed.'
Assert ($null -eq (Get-LoopbackPort 'http://127.0.0.1:99999')) 'Invalid ports must not be probed.'
Assert ($null -eq (Get-LoopbackPort '${PROXY_URL}')) 'Do not evaluate dotenv expressions.'
Assert ((Get-HttpFinding '401') -eq 'HTTP 401') 'Report the actual unauthenticated HTTP result.'
Assert ((Get-HttpFinding '000') -eq 'HTTP 000') 'Failed HTTP probe must be reported.'
Assert ((Format-HttpResult '401|127.0.0.1|0.001|0.002|0.003|0.004|0.005' 0 5) -match 'HTTP 401; curl_exit=0; ip=127.0.0.1; dns=0.001s') 'HTTP metrics must be included.'
Assert ((Format-HttpResult '' -1 8000) -eq 'HTTP 000; curl_exit=-1; elapsed=8000ms') 'Failed probes must retain exit and duration.'
Assert ((Get-ProxyDisplay 'http://user:password@proxy.local:7890') -eq 'http://REDACTED@proxy.local:7890') 'Keep proxy destination and mask credentials.'
Assert ((ConvertTo-NativeArgument 'a"b') -eq '"a\"b"') 'Native arguments must quote embedded quotes.'

$root = Join-Path ([IO.Path]::GetTempPath()) ('codexbei-diagnostic-test-' + [Guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($root)
$names = @('CODEX_HOME', 'LOCALAPPDATA', 'CODEXBEI_PROXY_REPAIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    $env:CODEX_HOME = $root
    $env:LOCALAPPDATA = $root
    # Keep SystemRoot intact: ARM64 .NET Framework needs it to load System.Web for JSON.
    $missingTool = Invoke-Bounded (Join-Path $root 'missing-tool.exe') @()
    Assert ($missingTool.code -eq -1) 'Missing native tools must return a failed probe.'
    $env:HTTPS_PROXY = 'http://private-user:fixture-password@example.invalid:8000'
    $env:HTTP_PROXY = ''
    $env:ALL_PROXY = ''
    $env:NO_PROXY = '*'
    $envPath = Join-Path $root '.env'
    $original = "API_KEY=fixture-secret`r`nHTTPS_PROXY=http://private-user:fixture-password@example.invalid:7890`r`nNO_PROXY=localhost`r`n"
    [IO.File]::WriteAllText($envPath, $original)
    $config = Join-Path $root 'config.toml'
    [IO.File]::WriteAllText($config, 'model = "fixture"')
    $selected = if ($config -match '^[A-Z]:\\') { '\\?\' + $config } else { $config }
    $raw = & $script -BaseUrl 'https://example.invalid/v1' -ConfigPath $selected
    $report = $raw | ConvertFrom-Json
    Assert ($report.checks.name -notcontains '配置位置') 'Do not warn about the extended spelling of the default configuration.'
    Assert (@($report.checks | Where-Object { $_.name -eq '所选配置文件' -and $_.status -eq 'ok' }).Count -eq 1) 'The selected file must still be detected.'
    $other = Join-Path $root 'work.config.toml'
    [IO.File]::WriteAllText($other, 'model = "fixture"')
    $different = & $script -BaseUrl 'invalid' -ConfigPath $other | ConvertFrom-Json
    Assert (@($different.checks | Where-Object { $_.name -eq '配置位置' -and $_.status -eq 'warning' }).Count -eq 1) 'A separate configuration must still produce one location warning.'
    Assert $report.hasDotEnvProxy 'The report must detect .env overrides.'
    Assert ($raw -notmatch 'fixture-secret|fixture-password|private-user') 'Report leaked private content.'
    Assert ([IO.File]::ReadAllText($envPath) -eq $original) 'Diagnostic changed .env.'
    Assert ($env:NO_PROXY -eq '*') 'Diagnostic loaded dotenv into its own environment.'
    Assert (@($report.checks | Where-Object { $_.name -eq '直连 HTTPS' -and $_.status -eq 'warning' }).Count -eq 1) 'An unreachable endpoint must not be reported as success.'

    # The only real writes below are in this fixture. Never touch HKCU.
    $fakeUser = @{}
    function Get-UserProxy([string]$Name) { return $fakeUser[$Name] }
    function Remove-UserProxy([string]$Name) {
        if (![IO.File]::ReadAllText($envPath).StartsWith('# ')) { throw 'wrong order' }
        $fakeUser.Remove($Name)
    }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        $port = $listener.LocalEndpoint.Port
        $local = "http://127.0.0.1:$port"
        Inspect-Proxy '环境变量：User' HTTP_PROXY $local
        Assert ($targets.Count -eq 0) 'A running proxy must not be offered for repair.'
        $listener.Stop()
        $ports.Clear()
        Inspect-Proxy '环境变量：Process' HTTP_PROXY $local
        Inspect-Proxy '环境变量：Machine' HTTPS_PROXY $local
        Inspect-Proxy '环境变量：User' NO_PROXY $local
        Inspect-Proxy '环境变量：User' HTTP_PROXY 'http://proxy.example.invalid:8000'
        Inspect-Proxy '环境变量：User' ALL_PROXY 'http://user:secret@127.0.0.1:8080'
        Assert ($targets.Count -eq 0) 'Never offer machine, process-only, bypass, remote or credentialed values.'
        $fakeUser.HTTP_PROXY = $local
        Inspect-Proxy '环境变量：User' HTTP_PROXY $local
        Assert ($targets.Count -eq 1) 'A refused user proxy must be repairable even without .env.'
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
        $listener.Start()
        $result = Invoke-ProxyRepair $envPath $targets.ToArray()
        Assert ($result.removed.Count -eq 0 -and $fakeUser.HTTP_PROXY -eq $local) 'A recovered proxy must survive.'
        $listener.Stop()
        $fakeUser.HTTP_PROXY = 'http://127.0.0.1:1/changed'
        $result = Invoke-ProxyRepair $envPath $targets.ToArray()
        Assert ($result.failed -eq 0 -and $fakeUser.HTTP_PROXY -match 'changed') 'A changed variable must survive.'
        $fakeUser.HTTP_PROXY = $local
        $first = "export https_proxy = '$local'  # keep"
        $rest = "KEY=fixture-secret`n# ALL_PROXY=$local`r`nNO_PROXY=*`r`nHTTP_PROXY=https://remote.example:3128`n"
        $last = "ALL_PROXY=$local"
        $original = "$first`r`n$rest$last"
        [IO.File]::WriteAllText($envPath, $original, [Text.UTF8Encoding]::new($true))
        $scan = & $script -BaseUrl 'https://example.invalid/v1' | ConvertFrom-Json
        $fileTargets = @($scan.repairTargets | Where-Object { $_.source -eq 'dotEnv' })
        Assert ($fileTargets.Count -eq 2) 'Expected two local .env targets only.'
        Assert ([IO.File]::ReadAllText($envPath) -ceq $original) 'The scan must stay read-only.'
        $plan = @($fileTargets) + $targets.ToArray()
        $result = Invoke-ProxyRepair $envPath $plan
        Assert ($result.commented -eq 2 -and $result.removed.Count -eq 1 -and $result.failed -eq 0) 'Comment before clearing the matching user variable.'
        Assert (!$fakeUser.ContainsKey('HTTP_PROXY')) 'The matching user variable should be removed.'
        $expected = [char]0xFEFF + "# $first`r`n$rest# $last"
        Assert ([string]::Equals((Read-DotEnv $envPath), $expected, [StringComparison]::Ordinal)) 'Keep BOM, comments, unrelated lines, mixed newlines and final EOF.'
        $again = Invoke-ProxyRepair $envPath $plan
        Assert (!$again.commented -and !$again.removed.Count) 'Repeated repair must not double-comment or re-remove.'
        # Exercise the actual JSON entry point with a file-only plan.
        [IO.File]::WriteAllText($envPath, $first)
        $env:CODEXBEI_PROXY_REPAIR = ConvertTo-Json -InputObject @($fileTargets[0]) -Compress
        $single = & $script -Repair | ConvertFrom-Json
        Assert ($single.commented -eq 1 -and $single.removed.Count -eq 0 -and $single.failed -eq 0) 'The script accepts a single confirmed file target.'
        Assert ((Read-DotEnv $envPath) -ceq "# $first") 'Do not add a BOM or line break.'
        [IO.File]::WriteAllText($envPath, "HTTP_PROXY=$local")
        $stale = & $script -Repair | ConvertFrom-Json
        Assert (!$stale.commented -and (Read-DotEnv $envPath) -ceq "HTTP_PROXY=$local") 'Do not change a replaced assignment.'
        $multi = @(Get-ProxyDefinitions ("KEY='multiline`nHTTP_PROXY=$local`nend'"))
        Assert (!$multi[0].simple) 'Do not modify apparent assignments inside multiline values.'
        $invalid = $false
        try { Invoke-ProxyRepair $envPath @([pscustomobject]@{source='user'; name='PATH'; value=$local}) }
        catch { $invalid = $true }
        Assert $invalid 'Reject unsanctioned variable names.'
    } finally { $listener.Stop() }
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    Remove-Item -LiteralPath $root -Recurse -Force
}
Write-Output 'Windows diagnostics script tests passed.'
