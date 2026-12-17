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

Assert ((Get-WinHttpMode 0 '直接访问(没有代理服务器)。') -eq 'DIRECT') 'Direct WinHTTP is not a proxy.'
Assert ((Get-WinHttpMode 0 'Proxy Server(s) : 127.0.0.1:10808') -eq 'PROXY') 'Identify an explicit WinHTTP proxy.'
Assert ((Get-WinHttpMode 0 'unrecognized') -eq 'UNKNOWN') 'Do not infer a proxy from an unknown language.'
Assert ((Get-WinHttpDumpMode 0 "pushd winhttp`r`nreset proxy`r`npopd") -eq 'DIRECT') 'Recognize direct mode from localized netsh output.'
Assert ((Get-WinHttpDumpMode 0 "reset proxy`nset proxy proxy-server=localhost:3128") -eq 'PROXY') 'Do not mistake a configured proxy for direct mode.'
Assert ((Get-WinHttpDumpMode 1 'reset proxy') -eq 'UNKNOWN') 'Do not trust failed netsh output.'
Assert ((Get-ProbeStage 28 ('000||0.008413|0.000000|0.000000|0.000000|4.014637' -split '\|')) -eq 'TCP_TIMEOUT') 'Recognize timeout after successful DNS.'
Assert ((Get-ProbeStage 28 ('000||0|0|0|0|4' -split '\|')) -eq 'TIMEOUT') 'Missing timings cannot identify the failed phase.'
Assert ((Get-ProbeStage 28 ('000||0.1|0.2|0|0|4' -split '\|')) -eq 'TLS_TIMEOUT') 'Separate TLS handshake from TCP.'
Assert ((Get-ProbeStage 28 ('000||0.1|0.2|0.3|0|4' -split '\|')) -eq 'FIRST_BYTE_TIMEOUT') 'Identify first-byte timeout.'
Assert ((Get-ProbeStage 28 ('200||0.1|0.2|0.3|0.4|4' -split '\|')) -eq 'TRANSFER_TIMEOUT') 'A partial response can time out.'
Assert ((Get-ProbeStage 60 @('000')) -eq 'CERTIFICATE') 'Do not misdiagnose invalid certificates.'
Assert ((Get-ProbeStage 6 @('000')) -eq 'DNS') 'Identify lookup failure.'
& {
    # Simulate the complete scan without using a public endpoint or a real proxy.
    $rows = New-Object 'System.Collections.Generic.List[object]'
    $targets = New-Object 'System.Collections.Generic.List[object]'
    $scanTimer = [Diagnostics.Stopwatch]::StartNew()
    $calls = New-Object 'System.Collections.Generic.List[object]'
    function Test-EndpointTcp($Address, $Port) {
        Assert ($Address.ToString() -eq '127.0.0.1' -and $Port -eq 8443) 'Use only the configured address and port.'
        return 'TIMEOUT'
    }
    function Invoke-Bounded($File, $Arguments, $Seconds) {
        $calls.Add($Arguments)
        if ($healthy) { return [pscustomobject]@{ code=0; text='401|127.0.0.1|0.01|0.02|0.03|0.04|0.05' } }
        return [pscustomobject]@{ code=28; text='000||0.008413|0.000000|0.000000|0.000000|4.014637' }
    }
    $healthy = $false
    Invoke-NetworkChecks ([Uri]'https://127.0.0.1:8443/v1')
    Assert ($rows[0].detail -match 'TCP 建连超时' -and $rows[0].status -eq 'warning') 'Show actionable advice first.'
    Assert ($calls.Count -eq 3 -and $calls[2] -contains '-4' -and $calls[2] -contains '--noproxy') 'Only retry resolved families, directly.'
    Assert ($rows.detail -match 'tcp=TIMEOUT' -and !$targets.Count) 'TCP failure alone must never create a repair plan.'
    $failed = [pscustomobject]@{ stage='TCP_TIMEOUT'; ok=$false }
    $ok = [pscustomobject]@{ stage='HTTP'; ok=$true; http='401' }
    $partial = [pscustomobject]@{ stage='TRANSFER_TIMEOUT'; ok=$false; http='200' }
    Assert (!(Test-ProxyCandidate $failed $failed $partial $failed)) 'Do not suggest changing proxy when the IPv4 retry already received an HTTP response.'
    Assert (!(Test-ProxyCandidate $failed $failed $failed $partial)) 'Do not suggest changing proxy when the IPv6 retry already received an HTTP response.'
    Assert ((Get-NetworkAdvice $failed $failed $partial $failed) -match '已收到 HTTP 响应') 'Retain evidence of a partial response.'
    Assert ((Get-NetworkAdvice $failed $failed $ok $failed) -match 'IPv4 复测可达，IPv6 复测失败') 'Compare dual-stack routes.'
    Assert ((Get-NetworkAdvice $ok $failed $null $null) -match '代理环境变量') 'Direct-only success needs route comparison.'
    $healthy = $true
    $rows.Clear()
    $calls.Clear()
    Invoke-NetworkChecks ([Uri]'https://127.0.0.1:8443/v1')
    Assert ($calls.Count -eq 2 -and $rows[0].detail -match '401' -and $rows[0].status -eq 'ok') 'No extra traffic for reachable unauthenticated endpoints.'
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('codexbei-diagnostic-test-' + [Guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($root)
$names = @('CODEX_HOME', 'LOCALAPPDATA', 'CODEXBEI_PROXY_REPAIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    $env:CODEX_HOME = $root
    $env:LOCALAPPDATA = $root
    & {
        $rows = New-Object 'System.Collections.Generic.List[object]'
        $targets = New-Object 'System.Collections.Generic.List[object]'
        $scanTimer = [Diagnostics.Stopwatch]::StartNew()
        $fixturePath = Join-Path $root '.env'
        $internet = [pscustomobject]@{ ProxyEnable=0; ProxyServer='127.0.0.1:10808'; AutoConfigURL='' }
        function Get-ItemProperty { return $internet }
        function Get-LoopbackStatus { return 'CONNECTED' }
        function Test-EndpointTcp { return 'TIMEOUT' }
        function Test-CleanProxyEnvironment { return $clean }
        function Invoke-Bounded($File, $Arguments, $Seconds) {
            if ($Arguments -contains '--proxy') {
                Assert ($Arguments -contains 'http://127.0.0.1:10808' -and $Arguments -contains 'https://127.0.0.1/v1/models') 'Only test the saved loopback HTTP proxy against the selected URL.'
                if ($proxyWorks) { return [pscustomobject]@{code=0; text="$proxyStatus|127.0.0.1|0.01|0.02|1.41|1.90|1.91"} }
            } elseif ($directWorks) { return [pscustomobject]@{code=0; text='401|127.0.0.1|0.01|0.02|0.03|0.04|0.05'} }
            return [pscustomobject]@{code=28; text='000||0.008413|0|0|0|6.014637'}
        }
        $directWorks = $false
        $clean = $true
        $proxyWorks = $false
        $url = [Uri]'https://127.0.0.1/v1'
        Invoke-NetworkChecks $url $fixturePath
        Assert (!$targets.Count) 'A listening port alone cannot enable proxy repair.'
        $proxyWorks = $true
        $proxyStatus = '403'
        Invoke-NetworkChecks $url $fixturePath
        Assert (!$targets.Count) 'An HTTP error other than 401 cannot justify a new proxy.'
        $proxyStatus = '401'
        $internet.AutoConfigURL = 'https://example.invalid/fixture.pac'
        Invoke-NetworkChecks $url $fixturePath
        Assert (!$targets.Count) 'Do not offer manual proxy repair when a PAC is configured.'
        $internet.AutoConfigURL = ''
        Invoke-NetworkChecks $url $fixturePath
        Assert ($targets.Count -eq 1 -and $targets[0].source -eq 'addDotEnv' -and $rows[0].detail -match '10808') 'Offer a verified HTTP route.'
        Assert (!(Test-Path -LiteralPath $fixturePath)) 'An unconfirmed scan must not create a file.'
        $plan = @(($targets.ToArray() | ConvertTo-Json | ConvertFrom-Json))
        $targets.Clear()
        $directWorks = $true
        Assert (!(Invoke-ProxyRepair $fixturePath $plan).added) 'Skip if direct connectivity recovers.'
        $directWorks = $false
        $proxyWorks = $false
        Assert (!(Invoke-ProxyRepair $fixturePath $plan).added) 'Skip if the proxy stops responding.'
        $proxyWorks = $true
        $clean = $false
        Assert (!(Invoke-ProxyRepair $fixturePath $plan).added) 'Do not override existing proxy variables.'
        $clean = $true
        $internet.ProxyServer = '127.0.0.1:9999'
        Assert (!(Invoke-ProxyRepair $fixturePath $plan).added) 'Skip a changed proxy address.'
        foreach ($invalid in @('http://user:pass@127.0.0.1:10808','remote:10808','socks5://127.0.0.1:10808','127.0.0.1:65536')) {
            $internet.ProxyServer = $invalid
            Assert ($null -eq (Get-SavedHttpProxy)) 'Reject ambiguous or unsupported proxy settings.'
        }
        $internet.ProxyServer = '127.0.0.1:10808'
        Assert (!(Test-Path -LiteralPath $fixturePath)) 'Skipped operations must not write.'
        [IO.File]::WriteAllText($fixturePath,'KEEP=fixture')
        Assert (!(Invoke-ProxyRepair $fixturePath $plan).added -and [IO.File]::ReadAllText($fixturePath) -ceq 'KEEP=fixture') 'Never overwrite a file created after the scan.'
        [IO.File]::Delete($fixturePath)
        $proxyStatus = '200'
        $result = Invoke-ProxyRepair $fixturePath $plan
        Assert ($result.added -and !$result.failed -and (Read-DotEnv $fixturePath) -ceq "HTTPS_PROXY=http://127.0.0.1:10808`r`n") 'Create only a single verified HTTPS_PROXY assignment.'
        Invoke-NetworkChecks $url $fixturePath
        Assert (!$targets.Count -and $rows[0].detail -match '保持代理运行') 'A recheck must show the working Codex proxy without another write.'
        [IO.File]::Delete($fixturePath)
    }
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
        Assert ((Test-EndpointTcp ([Net.IPAddress]::Loopback) $port) -eq 'CONNECTED') 'A listening endpoint must pass the bounded TCP probe.'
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
