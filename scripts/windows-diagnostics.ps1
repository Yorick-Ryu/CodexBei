# Windows PowerShell 5.1 / PowerShell 7. Read-only unless -Repair is explicitly selected.
[CmdletBinding()]
param(
    [string]$BaseUrl = 'https://api.beiapi.top/v1',
    [string]$ConfigPath = '',
    [switch]$Repair,
    [switch]$LibraryOnly
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Get-ConfigComparisonPath([string]$Path) {
    # Only normalize for comparison. Keep the original path for file access and reporting.
    if ($Path.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $Path = '\\' + $Path.Substring(8)
    } elseif ($Path -match '^\\\\\?\\[A-Z]:\\') {
        $Path = $Path.Substring(4)
    }
    try { return [IO.Path]::GetFullPath($Path) }
    catch [IO.PathTooLongException] { return $Path }
}

function Get-ProxyDefinitions([string]$Text) {
    # Keep line numbers so repair can recheck the exact assignment.
    $number = 0
    $simple = $true
    foreach ($line in ($Text.TrimStart([char]0xFEFF) -split "\r?\n")) {
        $number++
        # A proxy-looking line inside a multiline value must never be edited.
        if ($line -match '^\s*(?:export\s+)?[\w.]+\s*=\s*(["''])(.*)$' -and
            $Matches[2] -notmatch ('(?<!\\)' + [regex]::Escape($Matches[1]))) { $simple = $false }
        if ($line -match '\\$') { $simple = $false }
        if ($line -match '^\s*(?:export\s+)?((?:HTTP|HTTPS|ALL|NO)_PROXY)\s*=(.*)$') {
            $name = $Matches[1].ToUpperInvariant()
            $value = $Matches[2].Trim() -replace '\s+#.*$', ''
            [pscustomobject]@{ name = $name; value = $value; line = $number; simple = $simple }
        }
    }
}
function Get-LoopbackPort([string]$Value) {
    $candidate = $Value.Trim().Trim('"', "'")
    # Only inspect literal loopback addresses. Never resolve or connect to arbitrary proxy hosts.
    if ($candidate -match '^(?:(?:https?|socks5h?)://)?(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})/?$') {
        $port = [int]$Matches[1]
        if ($port -gt 0 -and $port -le 65535) { return $port }
    }
    return $null
}
function ConvertTo-NativeArgument([string]$Value) {
    # Windows CommandLineToArgvW-compatible quoting; no shell evaluation.
    '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"'
}
function Invoke-Bounded([string]$File, [string[]]$Arguments, [int]$Seconds = 4) {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $File
    $start.Arguments = ($Arguments | ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    try {
        [void]$process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($Seconds * 1000)) {
            $process.Kill()
            return [pscustomobject]@{ code = -1; text = '' }
        }
        $result = [pscustomobject]@{ code = $process.ExitCode; text = $stdout.GetAwaiter().GetResult(); diagnostic = '' }
        if ($result.code -ne 0 -and [IO.Path]::GetFileName($File) -eq 'curl.exe') {
            $result.diagnostic = Get-CurlDiagnostic $stderr.GetAwaiter().GetResult()
        }
        return $result
    } catch { return [pscustomobject]@{ code = -1; text = '' } }
    finally { $process.Dispose() }
}
function Get-LoopbackStatus([int]$Port, [string]$Value) {
    $addresses = if ($Value -match 'localhost') { @('127.0.0.1', '::1') } elseif ($Value -match '\[::1\]') { @('::1') } else { @('127.0.0.1') }
    $status = 'UNREACHABLE'
    foreach ($address in $addresses) {
        $client = $null
        try {
            $ip = [Net.IPAddress]::Parse($address)
            $client = [Net.Sockets.TcpClient]::new($ip.AddressFamily)
            $task = $client.ConnectAsync($ip, $Port)
            if ($task.Wait(350) -and $client.Connected) { return 'CONNECTED' }
            # Windows can delay ConnectionRefused beyond the short probe.
            # A timeout alone is inconclusive. Also require an absent listener.
            $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
            if ($listeners.Port -contains $Port) { $status = 'UNKNOWN' }
        } catch {
            $cause = $_.Exception.GetBaseException()
            if ($cause -isnot [Net.Sockets.SocketException] -or $cause.SocketErrorCode -ne 'ConnectionRefused') { $status = 'UNKNOWN' }
        } finally { if ($client) { $client.Dispose() } }
    }
    return $status
}
function Get-HttpFinding([string]$Code) {
    if ($Code -match '^[1-5][0-9]{2}$') { return "HTTP $Code" }
    return 'HTTP 000'
}
function Format-HttpResult([string]$Text, [int]$ExitCode, [long]$Elapsed) {
    $parts = $Text.Trim() -split '\|'
    if ($parts.Count -eq 7 -and $parts[0] -match '^\d{3}$' -and $parts[1] -match '^[0-9a-fA-F:.]*$' -and @($parts[2..6] | Where-Object { $_ -notmatch '^\d+(?:\.\d+)?$' }).Count -eq 0) {
        return "$(Get-HttpFinding $parts[0]); curl_exit=$ExitCode; ip=$($parts[1]); dns=$($parts[2])s; connect=$($parts[3])s; tls=$($parts[4])s; first_byte=$($parts[5])s; total=$($parts[6])s"
    }
    return "HTTP 000; curl_exit=$ExitCode; elapsed=${Elapsed}ms"
}
function Get-WinHttpMode([int]$Code, [string]$Text) {
    if ($Code -ne 0) { return 'UNKNOWN' }
    if ($Text -match 'Direct access|直接访问|直接存取') { return 'DIRECT' }
    if ($Text -match '(?im)^\s*(?:Proxy Server(?:\(s\))?|代理服务器|Proxy 伺服器)\s*[:：]\s*\S') { return 'PROXY' }
    return 'UNKNOWN'
}
function Get-WinHttpDumpMode([int]$Code, [string]$Text) {
    # Read only the command names. Never run a dump or include its values in the report.
    if ($Code -ne 0) { return 'UNKNOWN' }
    if ($Text -match '(?im)^\s*set\s+advproxy\b') { return 'UNKNOWN' }
    if ($Text -match '(?im)^\s*set\s+proxy\s+\S') { return 'PROXY' }
    if ($Text -match '(?im)^\s*reset\s+proxy\s*$') { return 'DIRECT' }
    return 'UNKNOWN'
}
function Get-ProbeStage([int]$Code, [string[]]$Parts) {
    if ($Code -eq 0 -and $Parts[0] -match '^[1-5]\d\d$') { return 'HTTP' }
    switch ($Code) {
        5 { return 'PROXY_DNS' }
        6 { return 'DNS' }
        7 { return 'TCP' }
        35 { return 'TLS' }
        60 { return 'CERTIFICATE' }
        28 {
            if ($Parts.Count -ne 7 -or @($Parts[2..5] | Where-Object { $_ -notmatch '^\d+(?:\.\d+)?$' }).Count) { return 'TIMEOUT' }
            if ([double]$Parts[5] -gt 0) { return 'TRANSFER_TIMEOUT' }
            if ([double]$Parts[4] -gt 0) { return 'FIRST_BYTE_TIMEOUT' }
            if ([double]$Parts[3] -gt 0) { return 'TLS_TIMEOUT' }
            if ([double]$Parts[2] -gt 0) { return 'TCP_TIMEOUT' }
            return 'TIMEOUT'
        }
        default { return 'UNKNOWN' }
    }
}
function Get-CurlDiagnostic([string]$Stderr) {
    # Keep curl's own trace and error text, never the HTTP headers, payload or proxy environment dump.
    $lines = foreach ($line in ($Stderr -split '\r?\n')) {
        if ($line -notmatch '^(\* |curl: )' -or $line -match '^\* (Uses proxy env variable|(?:Proxy|Server) auth using)\b') { continue }
        $safe = Get-ProxyDisplay $line
        $safe = $safe -replace '(?i)\b(authorization|cookie|x-api-key|api[_-]?key|access_token|token|password|passwd|secret)\s*[:=]\s*.*$', '$1=REDACTED'
        $safe = $safe -replace '(?i)\b(Bearer|Basic)\s+\S+', '$1 REDACTED'
        $safe = $safe -replace '(?i)(?<![\w/])[^@\s/:]+:[^@\s/]+@', 'REDACTED@'
        $safe
    }
    $text = $lines -join ([Environment]::NewLine + '  ')
    # Keep the error at the end even when verbose output is large.
    if ($text.Length -gt 3072) { return '[…] ' + $text.Substring($text.Length - 3072) }
    return $text
}
function Get-CurlFailure([string]$Diagnostic) {
    switch -Regex ($Diagnostic) {
        'SEC_E_ALGORITHM_MISMATCH|0x80090331\b' { return 'SEC_E_ALGORITHM_MISMATCH' }
        'SEC_E_UNTRUSTED_ROOT|0x80090325\b|CERT_E_UNTRUSTEDROOT|0x800B0109\b' { return 'UNTRUSTED_ROOT' }
        'CRYPT_E_NO_REVOCATION_CHECK|0x80092012\b' { return 'CRYPT_E_NO_REVOCATION_CHECK' }
        'CRYPT_E_REVOCATION_OFFLINE|0x80092013\b' { return 'CRYPT_E_REVOCATION_OFFLINE' }
        'WSAECONNRESET|connection (was )?reset|远程主机强迫关闭了一个现有的连接|(?:errno|error|错误)[:= ]+10054\b' { return 'CONNECTION_RESET' }
        'failed to receive handshake' { return 'HANDSHAKE_RECEIVE_FAILED' }
    }
}
function Get-CurlAdvice([string]$Failure) {
    switch ($Failure) {
        'SEC_E_ALGORITHM_MISMATCH' { return 'TLS 协商没有共同算法。请核对 Windows TLS 策略、系统更新及服务端支持的协议和套件。' }
        'UNTRUSTED_ROOT' { return '证书链的根证书不受信任。请核对证书颁发者、系统信任库及企业 HTTPS 检查设置。' }
        { $_ -in @('CRYPT_E_NO_REVOCATION_CHECK','CRYPT_E_REVOCATION_OFFLINE') } {
            return '无法完成证书吊销检查。请检查证书链及吊销查询服务的网络可达性，换网络复测。'
        }
        'CONNECTION_RESET' { return '连接被重置。请换手机热点对比，并检查本机网络软件及服务端日志。仅凭重置无法判断来源。' }
        'HANDSHAKE_RECEIVE_FAILED' { return '未能收到完整的 TLS 握手响应。请换网络复测，核对服务端 TLS 日志。' }
    }
}
function Test-IPv6Address([Net.IPAddress]$Address) {
    return ($Address.AddressFamily -eq 'InterNetworkV6' -and !$Address.IsIPv4MappedToIPv6)
}
function Get-LocalIPv6Status {
    try {
        if (![Net.Sockets.Socket]::OSSupportsIPv6) { return '系统未启用 IPv6。' }
        foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ($adapter.OperationalStatus -ne 'Up' -or $adapter.NetworkInterfaceType -eq 'Loopback') { continue }
            foreach ($entry in $adapter.GetIPProperties().UnicastAddresses) {
                # Count global unicast candidates (2000::/3), never log local addresses or adapter names.
                if ((Test-IPv6Address $entry.Address) -and ($entry.Address.GetAddressBytes()[0] -band 0xe0) -eq 0x20) {
                    return '检测到全局 IPv6 地址，实际连通性见直连测试。'
                }
            }
        }
        return '未检测到全局 IPv6 地址。可检查路由器或换手机热点对比。'
    } catch { return '无法读取网卡 IPv6 状态。' }
}
function Resolve-EndpointAddresses([string]$Hostname) {
    $lookup = [Net.Dns]::GetHostAddressesAsync($Hostname)
    if (!$lookup.Wait(2000)) { throw 'timeout' }
    return $lookup.Result
}
function Invoke-HttpsCheck([string]$Name, [string]$Target, [string[]]$Options, [int]$ConnectSeconds = 4) {
    $curl = Join-Path $env:SystemRoot 'System32/curl.exe'
    $arguments = @('-q', '--globoff', '-v', '--connect-timeout', "$ConnectSeconds", '--max-time', "$($ConnectSeconds + 2)", '-sS', '-o', 'NUL', '-w', '%{http_code}|%{remote_ip}|%{time_namelookup}|%{time_connect}|%{time_appconnect}|%{time_starttransfer}|%{time_total}')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $probe = Invoke-Bounded $curl ($arguments + $Options + @($Target)) ($ConnectSeconds + 4)
    $parts = $probe.text.Trim() -split '\|'
    $stage = Get-ProbeStage $probe.code $parts
    $note = ''
    if ($stage -eq 'HTTP' -and $Options -contains '-6') {
        # A tunnel may return an IPv4-mapped peer even when curl was passed -6.
        $peer = $null
        if (![Net.IPAddress]::TryParse($parts[1], [ref]$peer) -or !(Test-IPv6Address $peer)) {
            $stage = 'IPV6_UNVERIFIED'
            $note = '，无法确认 IPv6 连接，请检查代理或虚拟网卡。'
        }
    }
    $status = if ($stage -eq 'HTTP' -and $parts[0] -match '^[23]\d\d$|^401$') { 'ok' } else { 'warning' }
    $failure = Get-CurlFailure $probe.diagnostic
    if ($failure) { $note += "; error=$failure" }
    Add-Check $Name $status ("GET $Target; auth=NONE; " + (Format-HttpResult $probe.text $probe.code $timer.ElapsedMilliseconds) + "; stage=$stage$note")
    if ($probe.diagnostic) { Add-Check "$Name · curl 详情" 'info' $probe.diagnostic }
    return [pscustomobject]@{ stage=$stage; http=$parts[0]; ok=($status -eq 'ok'); failure=$failure; ip=$parts[1] }
}
function Test-HttpResponse($Probe) {
    # A transfer can time out after curl has received the HTTP status.
    return ($Probe.stage -eq 'HTTP' -or $Probe.http -match '^[1-5]\d\d$')
}
function Get-NetworkAdvice($Direct, $Default, $V4, $V6) {
    if ($Direct.ok -and $Default.ok) {
        if ($Direct.http -eq '401' -or $Default.http -eq '401') {
            return 'HTTPS 可达。未带密钥的测试收到 HTTP 401，尚未验证密钥、模型或对话。'
        }
        return '两次 HTTPS 测试均收到响应。若仍在重连，请核对 Codex 实际使用的代理、接口地址和对话错误。'
    }
    if ($Direct.ok) { return '直连可达，curl 默认连接异常。请检查代理环境变量和 NO_PROXY，并再次排查。' }
    if ($Default.ok) { return 'curl 默认连接可达，直连异常。请核对 Codex 与 curl 的代理设置，再对比手机热点。' }
    if ($Direct.stage -eq 'HTTP') {
        return "直连已收到 HTTP $($Direct.http)。请核对接口路径、访问限制和服务状态。本次未带密钥。"
    }
    if ($V4.ok -and $V6.ok) { return '初次直连失败，IPv4 和 IPv6 复测均可达。请再次排查，确认网络是否间歇超时。' }
    if ($V4.ok -and $null -ne $V6 -and !(Test-HttpResponse $V6)) { return 'IPv4 复测可达，IPv6 复测失败。请切换到手机热点对比两条线路。' }
    if ($V6.ok -and $null -ne $V4 -and !(Test-HttpResponse $V4)) { return 'IPv6 复测可达，IPv4 复测失败。请切换到手机热点对比两条线路。' }
    if ((Test-HttpResponse $V4) -or (Test-HttpResponse $V6)) { return '初次直连失败，分协议复测已收到 HTTP 响应。请核对下方状态码并再次排查。' }
    $specific = Get-CurlAdvice $Direct.failure
    if ($specific) { return "直连失败（$($Direct.stage)）。$specific" }
    switch ($Direct.stage) {
        'DNS' { return '直连无法解析接口域名。请确认地址拼写，并切换到手机热点重新排查。' }
        'TCP_TIMEOUT' { return '直连已完成域名解析，TCP 建连超时。请切换到手机热点再次排查，对比解析地址和连接结果。' }
        'TCP' { return '直连无法建立 TCP 连接。请核对接口地址和端口，并切换到手机热点再次排查。' }
        'CERTIFICATE' { return '直连证书校验失败。请检查系统时间、接口域名和证书信任设置。' }
        { $_ -in @('TLS','TLS_TIMEOUT') } { return '直连 TLS 握手未完成。请对比其他网络，并检查系统时间和 HTTPS 代理。' }
        'FIRST_BYTE_TIMEOUT' { return '直连 TLS 握手已完成，等待响应首字节超时。请稍后重试并核对服务状态。' }
        'TRANSFER_TIMEOUT' { return '直连已收到数据，但传输超时。请切换网络复测并核对服务状态。' }
        default { return '未能确定直连失败阶段。请检查下方 curl 退出码，切换到手机热点再次排查。' }
    }
}
function Test-EndpointTcp([Net.IPAddress]$Address, [int]$Port) {
    $client = $null
    try {
        $client = [Net.Sockets.TcpClient]::new($Address.AddressFamily)
        if (!$client.ConnectAsync($Address, $Port).Wait(2500)) { return 'TIMEOUT' }
        if ($client.Connected) { return 'CONNECTED' }
        return 'FAILED'
    } catch { return 'FAILED' }
    finally { if ($client) { $client.Dispose() } }
}
function Get-SavedHttpProxy {
    try {
        $internet = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
        if ($internet.AutoConfigURL -or $internet.ProxyEnable -ne 0) { return }
        # A disabled setting is only a candidate. Do not guess ports or proxy protocols.
        if ($internet.ProxyServer -match '^(?:http://)?127\.0\.0\.1:([0-9]{1,5})/?$') {
            $port = [int]$Matches[1]
            if ($port -gt 0 -and $port -le 65535) { return "http://127.0.0.1:$port" }
        }
    } catch { return }
}
function Test-CleanProxyEnvironment {
    foreach ($scope in @('Process','User','Machine')) {
        foreach ($name in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY')) {
            if ([Environment]::GetEnvironmentVariable($name, $scope)) { return $false }
        }
    }
    return $true
}
function Test-LocalHttpRoute([string]$Target, [string]$Proxy) {
    if (!$Proxy -or (Get-LoopbackStatus (Get-LoopbackPort $Proxy) $Proxy) -ne 'CONNECTED') { return $false }
    $result = Invoke-HttpsCheck '本机 HTTP 代理复测' $Target @('--proxy', $Proxy, '--noproxy', 'invalid.invalid') 5
    return ($result.ok -and $result.http -in @('200','401'))
}
function Test-ProxyCandidate($Direct, $Default, $V4, $V6) {
    return ($Direct.stage -in @('TCP','TCP_TIMEOUT') -and $Default.stage -in @('TCP','TCP_TIMEOUT') -and
        !(Test-HttpResponse $V4) -and !(Test-HttpResponse $V6))
}
function Get-LocalProxyAdvice([string]$Target, [string]$Path) {
    $proxy = Get-SavedHttpProxy
    if (!$proxy -or $targets.Count -or !(Test-CleanProxyEnvironment)) { return }
    $exists = Test-Path -LiteralPath $Path
    if ($exists) {
        # Only retest the exact single assignment created by this repair.
        try { if ((Read-DotEnv $Path).TrimEnd([char[]]"`r`n") -cne "HTTPS_PROXY=$proxy") { return } }
        catch { return }
    }
    if (!(Test-LocalHttpRoute $Target $proxy)) { return }
    if ($exists) { return "直连失败，Codex .env 中的 HTTP 代理 $proxy 可达。请保持代理运行，完全退出并重新打开 Codex。" }
    $targets.Add([pscustomobject]@{ source='addDotEnv'; name='HTTPS_PROXY'; value=$proxy; line=0; target=$Target })
    return "直连失败，经 $proxy 已收到接口响应。确认这是你信任的本机代理后，可为 Codex 启用该代理。"
}
function Add-CodexProxy([string]$Path, $Item) {
    $uri = [Uri]$Item.target
    if ($Item.name -cne 'HTTPS_PROXY' -or $Item.value -cnotmatch '^http://127\.0\.0\.1:[0-9]{1,5}$' -or
        !$uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
        !$uri.AbsolutePath.EndsWith('/models')) { throw 'invalid target' }
    if ((Test-Path -LiteralPath $Path) -or !(Test-CleanProxyEnvironment) -or (Get-SavedHttpProxy) -cne $Item.value) { return $false }
    $direct = Invoke-HttpsCheck '直连 HTTPS' $uri.AbsoluteUri @('--noproxy','*')
    $default = Invoke-HttpsCheck 'curl 默认连接' $uri.AbsoluteUri @()
    if (!(Test-ProxyCandidate $direct $default $null $null) -or !(Test-LocalHttpRoute $uri.AbsoluteUri $Item.value)) { return $false }
    if (!(Test-CleanProxyEnvironment) -or (Get-SavedHttpProxy) -cne $Item.value) { return $false }
    # CreateNew fails if another process creates .env after the scan.
    $stream = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes("HTTPS_PROXY=$($Item.value)`r`n")
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    return $true
}
function Invoke-RouteCheck([string]$Name, [string]$Target, [string[]]$Options, [int]$Seconds) {
    # Invoke-Bounded allows four extra seconds. Reserve time for the kernel check and JSON.
    $available = 41 - [Math]::Ceiling($scanTimer.Elapsed.TotalSeconds)
    if ($available -lt 2) {
        Add-Check $Name 'info' 'SKIPPED_TIME_LIMIT'
        return
    }
    $budget = [Math]::Min($Seconds, [int]$available)
    return Invoke-HttpsCheck $Name $Target (@('--noproxy','*') + $Options) $budget
}
function Invoke-DomainComparison([string]$OtherHost, [string]$IP, $Primary) {
    $name = '同 IP 域名对照'
    if (!$IP -or !$Primary) {
        Add-Check $name 'info' '没有可比较的 IPv4 直连结果，已跳过。'
        return
    }
    if ($scanTimer.Elapsed.TotalSeconds -ge 37) {
        Add-Check $name 'info' 'SKIPPED_TIME_LIMIT'
        return
    }
    try {
        $other = @(Resolve-EndpointAddresses $OtherHost)
        if (!$other.Count) { throw 'empty' }
    } catch {
        Add-Check $name 'info' "$OtherHost 解析失败或超时，已跳过。"
        return
    }
    if ($other.IPAddressToString -notcontains $IP -or ($Primary.ip -and $Primary.ip -ne $IP)) {
        Add-Check $name 'info' "$OtherHost 与当前线路未确认使用同一 IPv4，已跳过。"
        return
    }
    # Keep the URL hostname for SNI and certificate validation, pin only the destination address.
    $peer = Invoke-RouteCheck $name "https://$OtherHost/v1/models" @('-4','--resolve',"${OtherHost}:443:$IP") 4
    if (!$peer) { return }
    if ($peer.ip -and $peer.ip -ne $IP) { return ' 实际连接 IP 不一致，请检查代理或虚拟网卡。' }
    if (!(Test-HttpResponse $Primary) -and (Test-HttpResponse $peer)) {
        return " 同一 IPv4（$IP）下 $OtherHost 收到 HTTP 响应，当前域名未收到。请复测并检查域名对应的证书、服务端配置和网络策略。"
    }
    if (!(Test-HttpResponse $Primary) -and !(Test-HttpResponse $peer)) {
        return " 同一 IPv4（$IP）下两个域名均未收到 HTTP 响应，请对比其他网络和 CF 优选。"
    }
}
function Invoke-NetworkChecks([Uri]$Uri, [string]$Path) {
    $target = $Uri.AbsoluteUri.TrimEnd('/') + '/models'
    $cfTarget = 'https://api-cf.beiapi.top/v1/models'
    $direct = Invoke-HttpsCheck '直连 HTTPS' $target @('--noproxy', '*')
    $default = Invoke-HttpsCheck 'curl 默认连接' $target @()
    $v4 = $v6 = $cf = $pinned = $null
    Add-Check '本机 IPv6' 'info' (Get-LocalIPv6Status)
    $addresses = @()
    try {
        $addresses = @(Resolve-EndpointAddresses $Uri.DnsSafeHost)
        if (!$addresses.Count) { throw 'empty' }
        $display = @($addresses | Select-Object -First 8)
        Add-Check 'DNS 复测' 'info' "$($Uri.DnsSafeHost) -> $($display.IPAddressToString -join ', ')"
    } catch { Add-Check 'DNS 复测' 'warning' 'LOOKUP_FAILED_OR_TIMEOUT' }
    if ($addresses.Count -and $direct.stage -in @('TCP','TCP_TIMEOUT','TIMEOUT') -and $scanTimer.Elapsed.TotalSeconds -lt 32) {
        $tcp = Test-EndpointTcp $addresses[0] $Uri.Port
        $tcpStatus = if ($tcp -eq 'CONNECTED') { 'ok' } else { 'warning' }
        Add-Check 'TCP 复测' $tcpStatus "ip=$($addresses[0]); port=$($Uri.Port); tcp=$tcp"
    }

    # Compare the preset routes even on a healthy primary. Keep private/custom endpoints self-contained.
    if ($target -ceq $cfTarget) {
        $cf = $direct
        $cfStatus = if ($cf.ok) { 'ok' } else { 'warning' }
        Add-Check 'CF 优选' $cfStatus "当前地址即 CF 优选，见直连 HTTPS。$(Get-HttpFinding $cf.http); stage=$($cf.stage)"
    } elseif ($Uri.DnsSafeHost -in @('api.beiapi.top','api-cf.beiapi.top','api.novapi.cn','api.dianapi.cn')) {
        $cf = Invoke-RouteCheck 'CF 优选' $cfTarget @() 4
    }

    $otherHost = switch -Exact ($target) {
        'https://api.beiapi.top/v1/models' { 'api.novapi.cn' }
        'https://api.novapi.cn/v1/models' { 'api.beiapi.top' }
        'https://api.dianapi.cn/v1/models' { 'api.beiapi.top' }
    }
    $hasV6 = @($addresses | Where-Object { Test-IPv6Address $_ }).Count -gt 0
    if ($addresses.AddressFamily -contains 'InterNetwork' -and (!$direct.ok -or $Uri.HostNameType -ne 'IPv4')) {
        $v4Options = @('-4')
        if ($otherHost) {
            $pinned = ($addresses | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1).IPAddressToString
            $v4Options += @('--resolve', "$($Uri.DnsSafeHost):443:$pinned")
        }
        $v4 = Invoke-RouteCheck 'IPv4 直连复测' $target $v4Options 8
    }
    if ($hasV6) {
        $v6 = Invoke-RouteCheck 'IPv6 直连复测' $target @('-6') 6
    } elseif (!$addresses.Count) {
        Add-Check 'IPv6 直连复测' 'info' '系统解析失败或超时，无法判断 IPv6 可用性。'
    } elseif ($Uri.HostNameType -eq 'IPv4') {
        Add-Check 'IPv6 直连复测' 'info' '当前接口使用 IPv4 地址，已跳过 IPv6。'
    } else {
        Add-Check 'IPv6 直连复测' 'info' '系统解析未返回可用的 IPv6 地址（AAAA），已跳过。'
    }

    $advice = Get-NetworkAdvice $direct $default $v4 $v6
    $status = if ($direct.ok -and $default.ok) { 'ok' } else { 'warning' }
    if ($Path -and (Test-ProxyCandidate $direct $default $v4 $v6) -and $scanTimer.Elapsed.TotalSeconds -lt 37) {
        $proxyAdvice = Get-LocalProxyAdvice $target $Path
        if ($proxyAdvice) { $advice = $proxyAdvice }
    }
    if (($direct.ok -or $default.ok) -and $v4 -and $v6 -and ($v4.ok -ne $v6.ok)) {
        $advice += if ($v4.ok) { ' IPv4 复测可达，IPv6 未通过。' } else { ' IPv6 复测可达，IPv4 未通过。' }
    }
    if ($otherHost) { $advice += Invoke-DomainComparison $otherHost $pinned $v4 }
    if ($Uri.DnsSafeHost -eq 'api.beiapi.top' -and !$direct.ok -and !$default.ok -and
        !(Test-HttpResponse $direct) -and !(Test-HttpResponse $default) -and
        $cf.ok -and $cf.http -in @('200','401')) {
        $advice += ' CF 优选可达，可在「API 地址」选择 https://api-cf.beiapi.top/v1 后重新配置。'
    }
    $rows.Insert(0, [pscustomobject]@{ name='网络判断'; status=$status; detail=$advice })
}

function Get-ProxyDisplay([string]$Value) {
    $safe = $Value -replace '(?i)(://)[^/@\s]+@', '$1REDACTED@'
    $safe = $safe -replace '(?i)([?&](?:api[_-]?key|token|password|secret)=)[^&#\s]+', '$1REDACTED'
    $safe = $safe -replace '\bsk-[A-Za-z0-9_-]+', 'REDACTED'
    return $safe
}
function Read-DotEnv([string]$Path) {
    $file = Get-Item -LiteralPath $Path -Force
    if ($file.Length -gt 1048576 -or $file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'unsafe file' }
    $utf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $text = $utf8.GetString([IO.File]::ReadAllBytes($Path))
    if ($text.Contains([char]0)) { throw 'unsupported encoding' }
    return $text
}
function Save-DotEnv([string]$Path, [string]$Original, [string]$Edited) {
    $tmp = Join-Path ([IO.Path]::GetDirectoryName($Path)) ([IO.Path]::GetRandomFileName())
    $stream = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
    try {
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes($Edited)
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if (![string]::Equals((Read-DotEnv $Path), $Original, [StringComparison]::Ordinal)) { throw 'changed' }
        [IO.File]::Replace($tmp, $Path, [NullString]::Value)
    } finally { [IO.File]::Delete($tmp) }
}
function Get-UserVariable([string]$Name) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if (!$key) { return $null }
    try { return $key.GetValue($Name, $null, 'DoNotExpandEnvironmentNames') }
    finally { $key.Dispose() }
}
function Remove-UserVariable([string]$Name) {
    [Environment]::SetEnvironmentVariable($Name, [NullString]::Value, 'User')
}
# A custom launcher can be intentional. Never run or resolve the supplied path.
function Test-CliPathValue($Value) {
    return ($Value -is [string] -and $Value.Length -le 1024 -and
        $Value -match '^(?:[a-z]:|%[a-z_][a-z_0-9]*%)[\\/][^:*?"<>|\x00-\x1f]+\.(exe|cmd|bat)\z')
}
function Get-CliPath([string]$Scope) {
    if ($Scope -eq 'User') { return Get-UserVariable 'CODEX_CLI_PATH' }
    return [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', $Scope)
}
function Inspect-CliPath {
    $userPath = $null
    $machineClear = $false
    foreach ($scope in @('Process','User','Machine')) {
        $name = "CODEX_CLI_PATH：$scope"
        try { $value = Get-CliPath $scope }
        catch { Add-Check $name 'warning' 'READ_FAILED'; continue }
        if ($null -eq $value -or $value -ceq '') {
            Add-Check $name 'ok' 'UNSET'
            if ($scope -eq 'Machine') { $machineClear = $true }
            continue
        }
        $detail = '已设置，格式无法确认，已隐藏内容。'
        if (Test-CliPathValue $value) {
            $detail = "自定义路径=$value"
            if ($scope -eq 'User') { $userPath = $value }
            if ($value -match '[\\/]codex-history-compat\.exe\z') { $detail += '（历史记录兼容工具）' }
        }
        if ($scope -eq 'Machine') { $detail += ' 请联系管理员核对系统变量。' }
        if ($scope -eq 'Process') { $detail += ' 当前进程继承的值，重启后可能变化。' }
        Add-Check $name 'warning' $detail
    }
    if ($userPath -and $machineClear) {
        $targets.Add([pscustomobject]@{ source='user'; name='CODEX_CLI_PATH'; value=$userPath; line=0 })
        $rows.Insert(0, [pscustomobject]@{ name='Codex 启动'; status='warning'; detail='用户变量 CODEX_CLI_PATH 指定了自定义内核。若提示「无法加载组织设置」或启动无响应，可尝试恢复默认内核。' })
    }
}
function Invoke-CliPathRepair($Item) {
    if ($Item.source -cne 'user' -or $Item.name -cne 'CODEX_CLI_PATH' -or !(Test-CliPathValue $Item.value)) {
        throw 'invalid CLI target'
    }
    $result = [pscustomobject]@{ commented=0; removed=@(); failed=0 }
    try {
        if (Get-CliPath 'Machine') { return $result }
        $current = Get-CliPath 'User'
        if ($current -isnot [string] -or ![string]::Equals($current, $Item.value, [StringComparison]::Ordinal)) { return $result }
        Remove-UserVariable 'CODEX_CLI_PATH'
        if ($null -ne (Get-CliPath 'User')) { throw 'not removed' }
        $result.removed = @('CODEX_CLI_PATH')
    } catch { $result.failed = 1 }
    return $result
}
function Test-RepairTarget([string]$Name, [string]$Value) {
    return ($Name -cin @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY') -and
        $Value -match '^(["'']?)(?:(?:https?|socks5h?)://)?(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}/?\1\z' -and
        $null -ne (Get-LoopbackPort $Value))
}
function Invoke-ProxyRepair([string]$Path, [object[]]$Targets) {
    $commented = 0
    $removed = @()
    $failed = 0
    if ($Targets.Count -eq 1 -and $Targets[0].source -ceq 'addDotEnv') {
        $added = $false
        try { $added = Add-CodexProxy $Path $Targets[0] } catch { $failed = 1 }
        return [pscustomobject]@{ commented=0; removed=@(); failed=$failed; added=$added }
    }
    if ($Targets.Count -gt 27) { throw 'invalid targets' }
    foreach ($item in $Targets) {
        if ($item.source -cnotin @('dotEnv','user') -or !(Test-RepairTarget $item.name $item.value)) { throw 'invalid target' }
    }
    $fileTargets = @($Targets | Where-Object { $_.source -eq 'dotEnv' })
    if ($fileTargets.Count) {
        try {
            $original = Read-DotEnv $Path
            $lines = $original -split '(?<=\n)'
            $entries = @(Get-ProxyDefinitions $original | Select-Object -First 24)
            $changed = 0
            foreach ($entry in $entries) {
                if (!$entry.simple -or !($fileTargets | Where-Object {
                    $_.line -eq $entry.line -and $_.name -ceq $entry.name -and $_.value -ceq $entry.value
                })) { continue }
                if ((Get-LoopbackStatus (Get-LoopbackPort $entry.value) $entry.value) -ne 'UNREACHABLE') { continue }
                $index = $entry.line - 1
                $lines[$index] = $lines[$index] -replace '^(\uFEFF?)', '$1# '
                $changed++
            }
            if ($changed) {
                Save-DotEnv $Path $original ($lines -join '')
                $commented = $changed
            }
        } catch { $failed += $fileTargets.Count }
    }
    foreach ($item in $Targets) {
        if ($item.source -ne 'user') { continue }
        try {
            if ((Get-LoopbackStatus (Get-LoopbackPort $item.value) $item.value) -ne 'UNREACHABLE') { continue }
            if ((Get-UserVariable $item.name) -cne $item.value) { continue }
            Remove-UserVariable $item.name
            if ($null -ne (Get-UserVariable $item.name)) { throw 'not removed' }
            $removed += $item.name
        } catch { $failed++ }
    }
    return [pscustomobject]@{ commented = $commented; removed = $removed; failed = $failed }
}
$rows = New-Object 'System.Collections.Generic.List[object]'
function Add-Check([string]$Name, [string]$Status, [string]$Detail) {
    $rows.Add([pscustomobject]@{ name = $Name; status = $Status; detail = $Detail })
}
$ports = @{}
$targets = New-Object 'System.Collections.Generic.List[object]'
function Inspect-Proxy([string]$Source, [string]$Name, [string]$Value, [int]$Line = 0) {
    if ($Name -eq 'NO_PROXY') {
        Add-Check $Source 'info' "NO_PROXY=$(Get-ProxyDisplay $Value)"
        return
    }
    if (-not $Value -or $Value -in @('""', "''")) {
        Add-Check $Source 'info' "$Name=EMPTY"
        return
    }
    $port = Get-LoopbackPort $Value
    $detail = "$Name=$(Get-ProxyDisplay $Value)"
    if ($null -ne $port) {
        $cacheKey = $Value.Trim()
        if (-not $ports.ContainsKey($cacheKey)) { $ports[$cacheKey] = Get-LoopbackStatus $port $Value }
        $detail += "; port=$port; tcp=$($ports[$cacheKey])"
        if ($ports[$cacheKey] -eq 'UNREACHABLE' -and (Test-RepairTarget $Name $Value)) {
            if ($Line -gt 0) { $targets.Add([pscustomobject]@{ source='dotEnv'; name=$Name; value=$Value; line=$Line }) }
            elseif ($Source -eq '环境变量：User') { $targets.Add([pscustomobject]@{ source='user'; name=$Name; value=$Value; line=0 }) }
        }
    }
    Add-Check $Source 'warning' $detail
}

if ($LibraryOnly) { return }
$scanTimer = [Diagnostics.Stopwatch]::StartNew()

$homeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$dotEnv = Join-Path $homeDir '.env'
if ($Repair) {
    $parsed = ConvertFrom-Json -InputObject $env:CODEXBEI_DIAGNOSTIC_REPAIR
    $plan = @($parsed)
    if ($plan.Count -eq 1 -and $plan[0].name -ceq 'CODEX_CLI_PATH') {
        Invoke-CliPathRepair $plan[0] | ConvertTo-Json -Depth 4
    } else {
        Invoke-ProxyRepair $dotEnv $plan | ConvertTo-Json -Depth 4
    }
    return
}
$hasDotEnvProxy = $false
try {
    if (Test-Path -LiteralPath $dotEnv -PathType Leaf) {
        $definitions = @(Get-ProxyDefinitions (Read-DotEnv $dotEnv))
        $hasDotEnvProxy = $definitions.Count -gt 0
        foreach ($entry in ($definitions | Select-Object -First 24)) {
            $line = if ($entry.simple) { $entry.line } else { 0 }
            Inspect-Proxy 'Codex .env' $entry.name $entry.value $line
        }
        if ($definitions.Count -gt 24) { Add-Check 'Codex .env' 'warning' 'entries>24; scanned=24' }
        if (-not $hasDotEnvProxy) { Add-Check 'Codex .env' 'ok' 'proxy_entries=0' }
    } else { Add-Check 'Codex .env' 'info' 'NOT_FOUND' }
} catch { Add-Check 'Codex .env' 'warning' 'READ_FAILED' }
if ($ConfigPath) {
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) { Add-Check '所选配置文件' 'ok' 'EXISTS' }
    else { Add-Check '所选配置文件' 'warning' 'NOT_FOUND' }
    $defaultConfig = Join-Path $homeDir 'config.toml'
    if ((Get-ConfigComparisonPath $ConfigPath) -ne (Get-ConfigComparisonPath $defaultConfig)) {
        Add-Check '配置位置' 'warning' "selected=$ConfigPath; default=$defaultConfig"
    }
}
foreach ($scope in @('Process', 'User', 'Machine')) {
    $count = 0
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')) {
        $value = [Environment]::GetEnvironmentVariable($name, $scope)
        if ($value) { $count++; Inspect-Proxy "环境变量：$scope" $name $value }
    }
    if (-not $count) { Add-Check "环境变量：$scope" 'info' 'HTTP_PROXY=UNSET; HTTPS_PROXY=UNSET; ALL_PROXY=UNSET; NO_PROXY=UNSET' }
}
try {
    $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    if ($settings.ProxyEnable -eq 1) {
        Add-Check 'Windows 手动代理' 'warning' "ProxyEnable=1; ProxyServer=$(Get-ProxyDisplay $settings.ProxyServer)"
    } else { Add-Check 'Windows 手动代理' 'info' "ProxyEnable=0; ProxyServer=$(Get-ProxyDisplay $settings.ProxyServer)（手动代理已关闭）" }
    if ($settings.AutoConfigURL) { Add-Check '自动代理脚本' 'warning' "AutoConfigURL=$(Get-ProxyDisplay $settings.AutoConfigURL)" }
} catch { Add-Check 'Windows 手动代理' 'warning' 'READ_FAILED' }
$winhttp = Invoke-Bounded (Join-Path $env:SystemRoot 'System32/netsh.exe') @('winhttp', 'show', 'proxy')
$mode = Get-WinHttpMode $winhttp.code $winhttp.text
if ($mode -eq 'UNKNOWN' -and $winhttp.code -eq 0) {
    $dump = Invoke-Bounded (Join-Path $env:SystemRoot 'System32/netsh.exe') @('winhttp','dump') 2
    $mode = Get-WinHttpDumpMode $dump.code $dump.text
}
$status = if ($mode -eq 'PROXY') { 'warning' } else { 'info' }
Add-Check 'WinHTTP' $status "mode=$mode; exit=$($winhttp.code)"

# Probe unauthenticated HTTPS only. Do not send keys, prompts, or requests to models.
try {
    $uri = [Uri]$BaseUrl
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw 'url' }
    Invoke-NetworkChecks $uri $dotEnv
} catch { Add-Check 'HTTPS 测试' 'warning' 'INVALID_URL_OR_PROBE_FAILED' }

if ($targets.Count -and $targets[0].source -ne 'addDotEnv') {
    $rows.Insert(0, [pscustomobject]@{ name='修复建议'; status='warning'; detail="检测到 $($targets.Count) 项不可达的本机代理配置。需要代理时请先启动代理软件，否则可核对清单并清除失效代理。" })
}
Inspect-CliPath
$candidates = New-Object 'System.Collections.Generic.List[string]'
if ($env:LOCALAPPDATA) {
    foreach ($name in @('Codex', 'ChatGPT')) {
        $root = Join-Path $env:LOCALAPPDATA "OpenAI/$name/bin"
        if (Test-Path -LiteralPath $root) {
            Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 3 |
                ForEach-Object { $candidates.Add((Join-Path $_.FullName 'codex.exe')) }
        }
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs/$name/resources/codex.exe"))
    }
}
try {
    Get-AppxPackage -ErrorAction Stop | Where-Object { $_.Name -in @('OpenAI.Codex', 'OpenAI.ChatGPT') } |
        ForEach-Object {
            $candidates.Add((Join-Path $_.InstallLocation 'app/resources/codex.exe'))
            $candidates.Add((Join-Path $_.InstallLocation 'resources/codex.exe'))
        }
} catch { Add-Check '商店版内核路径' 'info' 'APPX_QUERY_FAILED' }
$native = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($native) { $candidates.Add($native.Source) }
$found = $false
foreach ($file in @($candidates | Select-Object -Unique | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 5)) {
    if ($scanTimer.Elapsed.TotalSeconds -ge 48) { break }
    $result = Invoke-Bounded $file @('--version') 3
    if ($result.code -eq 0 -and $result.text -match '^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\s*$') {
        $found = $true
        Add-Check '内核版本' 'ok' "path=$file; version=$($Matches[1]); exit=$($result.code)"
        break
    }
}
if (-not $found) {
    if ($scanTimer.Elapsed.TotalSeconds -ge 48) { Add-Check '内核版本' 'info' 'SKIPPED_TIME_LIMIT' }
    else { Add-Check '内核版本' 'warning' 'NO_READABLE_VERSION' }
}
[pscustomobject]@{
    schemaVersion = 1
    hasDotEnvProxy = $hasDotEnvProxy
    repairTargets = @($targets.ToArray())
    checks = @($rows.ToArray())
} | ConvertTo-Json -Depth 5
