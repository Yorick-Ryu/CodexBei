$ErrorActionPreference = 'Stop'
$session = (Get-Process -Id $PID).SessionId

function Get-GptProcesses($executable) {
    $name = [IO.Path]::GetFileNameWithoutExtension($executable)
    Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object {
        $_.SessionId -eq $session -and $_.Path -eq $executable
    }
}

$targets = @(
    foreach ($name in @('ChatGPT', 'Codex')) {
        foreach ($package in @(Get-AppxPackage -Name ('OpenAI.' + $name))) {
            if ($package.Status -ne 'Ok' -or !$package.InstallLocation) { continue }
            $manifest = Get-AppxPackageManifest -Package $package.PackageFullName
            foreach ($app in $manifest.Package.Applications.Application) {
                if ($app.Executable -and $app.Id) {
                    @{
                        Executable = Join-Path $package.InstallLocation $app.Executable
                        AppId = $package.PackageFamilyName + '!' + $app.Id
                    }
                }
            }
        }
        $executable = Join-Path $env:LOCALAPPDATA ('Programs\' + $name + '\' + $name + '.exe')
        if (Test-Path -LiteralPath $executable -PathType Leaf) {
            @{ Executable = $executable }
        }
    }
)
if (!$targets.Count) { exit 2 }

$target = $targets[0]
$running = @()
foreach ($candidate in $targets) {
    $running = @(Get-GptProcesses $candidate.Executable)
    if ($running.Count) {
        $target = $candidate
        break
    }
}
if ($running.Count) {
    foreach ($process in $running) {
        if (!$process.HasExited) { [void]$process.CloseMainWindow() }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while (($remaining = @(Get-GptProcesses $target.Executable)).Count -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
    if ($remaining.Count) {
        # Closing the main window can leave the desktop app in the background.
        if ($remaining | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }) { exit 3 }
        $remaining | Stop-Process -ErrorAction SilentlyContinue
        $deadline = [DateTime]::UtcNow.AddSeconds(3)
        while (@(Get-GptProcesses $target.Executable).Count) {
            if ([DateTime]::UtcNow -ge $deadline) { exit 3 }
            Start-Sleep -Milliseconds 100
        }
    }
}

if ($target.AppId) {
    Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList ('shell:AppsFolder\' + $target.AppId)
} else {
    Start-Process -FilePath $target.Executable -WorkingDirectory (Split-Path -Parent $target.Executable)
}
$deadline = [DateTime]::UtcNow.AddSeconds(8)
while (!(Get-GptProcesses $target.Executable)) {
    if ([DateTime]::UtcNow -ge $deadline) { exit 4 }
    Start-Sleep -Milliseconds 100
}
exit 0
