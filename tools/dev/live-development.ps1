#Requires -Version 7.2
param([switch]$Once)

# pnpm/Expo/Next.js own the runtimes. This file integrates Surface launch,
# the three owner API forwards and Android reconnect only.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$apiPorts = @(3211, 3212, 3213)

function Get-ReversePlan([string[]]$Lines, [int[]]$Ports) {
    foreach ($port in $Ports) {
        $found = @($Lines | Where-Object { $_ -match "^\S+\s+tcp:$port\s+" })
        $state = if ($found.Count -eq 0) { 'missing' }
            elseif ($found.Count -eq 1 -and $found[0] -match "^\S+\s+tcp:$port\s+tcp:$port\s*$") { 'ready' }
            else { 'conflict' }
        [pscustomobject]@{ Port = $port; State = $state }
    }
}

function Get-AndroidDevice([string[]]$Lines, [string]$Selected) {
    $devices = @($Lines | ForEach-Object {
        if ($_ -match '^(\S+)\s+device(?:\s|$)') { $Matches[1] }
    })
    if ($Selected) {
        if ($Selected -cin $devices) { return $Selected }
    } elseif ($devices.Count -eq 1) { return $devices[0] }
    return $null
}

function Get-AppDefinitions {
    foreach ($folder in 'customer', 'merchant', 'captain', 'control-panel') {
        $directory = Join-Path $root "apps/$folder"
        $manifest = Get-Content (Join-Path $directory 'package.json') -Raw | ConvertFrom-Json
        $mobile = $folder -ne 'control-panel'
        $pattern = if ($mobile) { '^expo (start --dev-client --localhost --port (\d+))$' } else { '^next (dev -H 127\.0\.0\.1 -p (\d+))$' }
        if ($manifest.scripts.dev -cnotmatch $pattern) { throw "Unexpected native dev invocation: $folder" }
        $arguments = $Matches[1]
        $port = [int]$Matches[2]
        $appId = if ($mobile) {
            (Get-Content (Join-Path $directory 'mobile.config.json') -Raw | ConvertFrom-Json).androidPackage
        }
        $cli = if ($mobile) { 'node_modules/expo/bin/cli' } else { 'node_modules/next/dist/bin/next' }
        $child = if (!$mobile) {
            $package = Join-Path $directory 'node_modules/next'
            if (Test-Path -LiteralPath $package -PathType Container) {
                $target = [IO.Directory]::ResolveLinkTarget($package, $true)
                if ($target) { $package = $target.FullName }
                Join-Path $package 'dist/server/lib/start-server.js'
            }
        }
        [pscustomobject]@{
            Folder = $folder; Name = $manifest.name; Port = $port; Mobile = $mobile
            AppId = $appId; Directory = $directory; CliScript = Join-Path $directory $cli
            DevArguments = $arguments; ChildScript = $child
        }
    }
}

function Get-NodeInvocation($Process, [string]$ExpectedScript) {
    if (!$ExpectedScript -or $Process.Name -ine 'node.exe') { return }
    $command = [regex]::Match([string]$Process.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$')
    if (!$command.Success) { return }
    $tail = $command.Groups[1].Value
    # Only the direct pnpm invocation is admitted. Recognize a related
    # invocation after Node flags as a conflict even before it binds a port.
    $tokens = [regex]::Matches($tail, '(?:"([^"]+)"|(\S+))')
    for ($i = 0; $i -lt $tokens.Count; $i++) {
        $token = $tokens[$i]
        $path = if ($token.Groups[1].Success) { $token.Groups[1].Value } else { $token.Groups[2].Value }
        if ([IO.Path]::IsPathFullyQualified($path)) {
            try {
                if ([IO.Path]::GetFullPath($path) -ieq $ExpectedScript) {
                    return [pscustomobject]@{ Direct = $i -eq 0; Arguments = $tail.Substring($token.Index + $token.Length).TrimStart() }
                }
            } catch { return }
        }
        if ($i -eq 0 -and !$path.StartsWith('-')) { return }
    }
}

function Get-AppState($App, $Processes, $Listeners, [string]$Node) {
    $owners = @()
    foreach ($process in $Processes) {
        $invocation = Get-NodeInvocation $process $App.CliScript
        if (!$invocation) { continue }
        if (!$invocation.Direct -or !$Node -or $process.ExecutablePath -ine $Node -or $invocation.Arguments -cne $App.DevArguments) { return 'conflict' }
        $owners += $process
    }
    $bound = @($Listeners | Where-Object LocalPort -eq $App.Port)
    if ($owners.Count -gt 1) { return 'conflict' }
    if ($bound.Count -eq 0) {
        if ($owners.Count -eq 1) { return 'starting' }
        return 'missing'
    }
    if ($owners.Count -ne 1) { return 'conflict' }
    foreach ($listener in $bound) {
        if ($listener.LocalAddress -ne '127.0.0.1') { return 'conflict' }
        $process = @($Processes | Where-Object ProcessId -eq $listener.OwningProcess)
        if ($process.Count -ne 1) { return 'conflict' }
        if ($process[0].ProcessId -eq $owners[0].ProcessId) { continue }
        $invocation = Get-NodeInvocation $process[0] $App.ChildScript
        if (!$App.Mobile -and $invocation.Direct -and
            $process[0].ExecutablePath -ieq $Node -and
            $process[0].ParentProcessId -eq $owners[0].ProcessId -and !$invocation.Arguments) { continue }
        return 'conflict'
    }
    return 'ready'
}

function Get-ForwardArguments([switch]$Startup) {
    '-NT'
    '-o'; 'BatchMode=yes'
    '-o'; 'StrictHostKeyChecking=yes'
    '-o'; 'ExitOnForwardFailure=yes'
    if ($Startup) { '-o'; 'ConnectTimeout=8' }
    '-o'; 'ServerAliveInterval=20'
    '-o'; 'ServerAliveCountMax=3'
    foreach ($port in $apiPorts) {
        '-L'
        '127.0.0.1:{0}:127.0.0.1:{0}' -f $port
    }
    'bthwani-docker'
}

function Test-ForwardProcess($Process, [string]$Ssh) {
    if (!$Ssh -or $Process.Name -ine 'ssh.exe' -or $Process.ExecutablePath -ine $Ssh) { return $false }
    # The entrypoint and documented manual command emit these simple, unquoted
    # arguments. Admit their complete command lines, not a subset of options.
    $command = [regex]::Match([string]$Process.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$')
    if (!$command.Success) { return $false }
    $arguments = $command.Groups[1].Value
    $arguments -ceq ((Get-ForwardArguments) -join ' ') -or
        $arguments -ceq ((Get-ForwardArguments -Startup) -join ' ')
}

function Get-ForwardState($Processes, $Listeners, [string]$Ssh) {
    # Include a related but non-admitted process in conflict detection even
    # while it has not bound a port. Never replace an ambiguous owner.
    $ownerPortPattern = '(?:^|[\s:"])(?:{0})(?=[:\s"]|$)' -f ($apiPorts -join '|')
    $related = @($Processes | Where-Object {
        $_.Name -eq 'ssh.exe' -and $_.CommandLine -match '(?:\s|")bthwani-docker(?:\s|"|$)' -and
        $_.CommandLine -match $ownerPortPattern
    })
    $bound = @($Listeners | Where-Object LocalPort -in $apiPorts)
    if ($related.Count -gt 1) { return 'conflict' }
    if ($related.Count -eq 1 -and !(Test-ForwardProcess $related[0] $Ssh)) { return 'conflict' }
    if ($bound.Count -eq 0) {
        if ($related.Count -eq 1) { return 'starting' }
        return 'missing'
    }
    if ($related.Count -ne 1) { return 'conflict' }
    foreach ($listener in $bound) {
        if ($listener.LocalAddress -ne '127.0.0.1' -or $listener.OwningProcess -ne $related[0].ProcessId) { return 'conflict' }
    }
    if (@($bound.LocalPort | Select-Object -Unique).Count -ne $apiPorts.Count) { return 'starting' }
    return 'ready'
}

function Start-Forward($Ssh) {
    $info = [Diagnostics.ProcessStartInfo]::new($Ssh)
    $info.UseShellExecute = $false
    $info.RedirectStandardError = $true
    foreach ($arg in (Get-ForwardArguments -Startup)) {
        $info.ArgumentList.Add($arg)
    }
    $process = [Diagnostics.Process]::Start($info)
    [pscustomobject]@{ Process = $process; ErrorRead = $process.StandardError.ReadToEndAsync() }
}

function Get-HttpReady([int]$Port, [string]$Path) {
    try {
        $response = Invoke-WebRequest -Uri "http://localhost:$Port$Path" -TimeoutSec 3 -SkipHttpErrorCheck -NoProxy
        if ($response.StatusCode -ne 200) { return $false }
        if ($Path -eq '/status') {
            $content = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { $response.Content }
            return $content -match 'packager-status:running'
        }
        return $true
    } catch { return $false }
}

function Open-AndroidApp($Adb, $Device, $App) {
    # Expo SDK 58 supplies the development-client URL; do not invent a scheme.
    $link = Invoke-RestMethod -Uri "http://127.0.0.1:$($App.Port)/_expo/open?platform=android&runtime=custom" -TimeoutSec 5 -NoProxy
    if ($link.appId -cne $App.AppId -or $link.runtime -ne 'custom' -or
        $link.url -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://[^\s''"<>]+$') {
        throw "Expo launch identity mismatch: $($App.Folder)"
    }
    $expectedUrl = [regex]::Escape([uri]::EscapeDataString("http://127.0.0.1:$($App.Port)"))
    if ($link.url -notmatch "[?&]__expo_url=$expectedUrl(?:&|$)") { throw "Expo launch origin mismatch: $($App.Folder)" }
    $installed = & $Adb -s $Device shell pm path $App.AppId 2>$null
    if ($LASTEXITCODE -ne 0 -or !($installed -match '^package:')) { throw "Missing installed development client: $($App.Folder)" }
    $result = & $Adb -s $Device shell am start -W -a android.intent.action.VIEW -d "'$($link.url)'" -p $App.AppId 2>&1
    if ($LASTEXITCODE -ne 0 -or !($result -match '^Status:\s+ok\s*$') -or ($result -match 'Error:|Exception')) {
        throw "Android launch not confirmed: $($App.Folder)"
    }
}

function Get-ChromeProfileDirectory($ProfileCache, [string]$Account) {
    if ([string]::IsNullOrWhiteSpace($Account)) { throw 'Configure the local BTHWANI_OPERATOR_CHROME_ACCOUNT user environment variable.' }
    $profiles = @($ProfileCache.PSObject.Properties | Where-Object { $_.Value.user_name -ieq $Account })
    if ($profiles.Count -ne 1 -or $profiles[0].Name -notmatch '^(Default|Profile \d+)$') {
        throw 'The configured Chrome account must match exactly one existing standard profile.'
    }
    return $profiles[0].Name
}

function Open-OperatorWeb($Operator) {
    $account = [Environment]::GetEnvironmentVariable('BTHWANI_OPERATOR_CHROME_ACCOUNT', 'User')
    $chromeRoot = Join-Path $env:LOCALAPPDATA 'Google/Chrome/User Data'
    $state = Get-Content (Join-Path $chromeRoot 'Local State') -Raw | ConvertFrom-Json
    $profile = Get-ChromeProfileDirectory $state.profile.info_cache $account
    if (!(Test-Path -LiteralPath (Join-Path $chromeRoot $profile) -PathType Container)) {
        throw 'The configured Chrome profile directory is missing.'
    }
    $chrome = @(
        (Join-Path $env:ProgramFiles 'Google/Chrome/Application/chrome.exe')
        (Join-Path $env:LOCALAPPDATA 'Google/Chrome/Application/chrome.exe')
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (!$chrome) { throw 'Google Chrome is not installed in its standard location.' }
    $info = [Diagnostics.ProcessStartInfo]::new($chrome)
    $info.UseShellExecute = $false
    $info.ArgumentList.Add("--profile-directory=$profile")
    $info.ArgumentList.Add("http://localhost:$($Operator.Port)/")
    $process = [Diagnostics.Process]::Start($info)
    $process.Dispose()
}

function Start-LiveDevelopment {
    if (!$IsWindows) { throw 'The daily connected-device development environment is on Surface (Windows).' }
    $apps = @(Get-AppDefinitions)
    $ports = @($apps | Where-Object Mobile | ForEach-Object Port) + $apiPorts
    $allPorts = @($apps.Port) + $apiPorts
    if (@($allPorts | Select-Object -Unique).Count -ne $allPorts.Count) { throw 'Duplicate development port' }
    $adb = (Get-Command adb.exe -ErrorAction SilentlyContinue).Source
    $ssh = (Get-Command ssh.exe -ErrorAction SilentlyContinue).Source
    $pnpm = (Get-Command pnpm.cmd -ErrorAction Stop).Source
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $mutex = [Threading.Mutex]::new($false, 'Local\BThwaniSurfaceLiveDevelopment')
    $acquired = $false
    try {
        try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { Write-Host 'The live development connection session is already active.'; return }
        $reported = @{}
        function Report-State($Key, $Value) {
            if ($reported[$Key] -ne $Value) { Write-Host "$Key : $Value"; $reported[$Key] = $Value }
        }
        $starts = @{}
        $launchers = @{}
        $opened = @{}
        $selectedDevice = $env:ANDROID_SERIAL
        $forward = $null
        $sshBlocked = $false
        $nextForward = [datetime]::MinValue
        $browserOpened = $false
        do {
            $processes = @(Get-CimInstance Win32_Process)
            $listeners = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -in $allPorts)
            $states = @{}
            $missing = @()
            foreach ($app in $apps) {
                $state = Get-AppState $app $processes $listeners $node
                $states[$app.Folder] = $state
                Report-State $app.Folder $state
                $launcher = $launchers[$app.Folder]
                if ($launcher -and $launcher.HasExited) {
                    $launcher.Dispose()
                    $launchers.Remove($app.Folder)
                    $launcher = $null
                }
                if ($state -eq 'missing' -and !$launcher) {
                    if ([int]$starts[$app.Folder] -lt 2) { $missing += $app }
                    else { Report-State "$($app.Folder) startup" 'retry budget exhausted; inspect native pnpm output' }
                }
            }
            foreach ($app in $missing) {
                # Independent native pnpm processes: a slow or failed start cannot duplicate another app.
                $starts[$app.Folder] = [int]$starts[$app.Folder] + 1
                try {
                    $launchers[$app.Folder] = Start-Process -FilePath $pnpm -ArgumentList @('--filter', $app.Name, 'run', 'dev') -WorkingDirectory $root -PassThru
                } catch { Report-State "$($app.Folder) startup" 'native pnpm launch failed; inspect the executable and console' }
            }
            if ($forward -and $forward.Process.HasExited) {
                $errorText = $forward.ErrorRead.GetAwaiter().GetResult()
                if ($errorText -match '(?i)permission denied|host key verification failed|host identification has changed|administratively prohibited|forwarding disabled' -or
                    ($forward.Process.ExitCode -ne 0 -and $errorText -notmatch '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted')) {
                    $sshBlocked = $true
                    Write-Warning 'SSH failed with a non-transient or unclassified error; inspect the native SSH connection before retrying.'
                }
                $forward.Process.Dispose()
                $forward = $null
                $nextForward = [datetime]::UtcNow.AddSeconds(5)
            }
            $forwardState = Get-ForwardState $processes $listeners $ssh
            Report-State 'Owner SSH' $forwardState
            if ($forwardState -eq 'missing' -and !$forward -and !$sshBlocked -and [datetime]::UtcNow -ge $nextForward) {
                if ($ssh) {
                    try { $forward = Start-Forward $ssh }
                    catch {
                        $sshBlocked = $true
                        Report-State 'Owner SSH startup' 'native SSH launch failed; inspect the executable and configuration'
                    }
                } else { Report-State 'Owner SSH startup' 'ssh.exe not installed' }
            }
            if ($forwardState -eq 'ready') {
                foreach ($port in $apiPorts) { Report-State "API $port" $(if (Get-HttpReady $port '/health') { 'HTTP 200' } else { 'unavailable' }) }
            }
            if (!$browserOpened -and $states['control-panel'] -eq 'ready') {
                $operator = $apps | Where-Object Folder -eq 'control-panel'
                # The verified listener owns the route; Chrome may display its initial compile
                # or an application error without delaying the other development surfaces.
                try {
                    Open-OperatorWeb $operator
                    $browserOpened = $true
                    Report-State 'Operator Web' 'Chrome profile opened'
                } catch { Report-State 'Operator Web' $_.Exception.Message }
            }
            if ($adb) {
                $deviceLines = @(& $adb devices 2>$null)
                $device = if ($LASTEXITCODE -eq 0) { Get-AndroidDevice $deviceLines $selectedDevice }
                if ($device) {
                    if (!$selectedDevice) { $selectedDevice = $device }
                    Report-State 'Android' 'authorized device connected'
                    $lines = @(& $adb -s $device reverse --list 2>$null)
                    if ($LASTEXITCODE -eq 0) {
                        foreach ($item in @(Get-ReversePlan $lines $ports)) {
                            if ($item.State -eq 'missing') {
                                & $adb -s $device reverse --no-rebind "tcp:$($item.Port)" "tcp:$($item.Port)" 2>$null | Out-Null
                            }
                        }
                        $lines = @(& $adb -s $device reverse --list 2>$null)
                        if ($LASTEXITCODE -eq 0) {
                            $plan = @(Get-ReversePlan $lines $ports)
                            foreach ($item in $plan) { Report-State "ADB $($item.Port)" $item.State }
                            foreach ($app in @($apps | Where-Object Mobile)) {
                                $key = "$device/$($app.Folder)"
                                if ($opened[$key] -or $states[$app.Folder] -ne 'ready' -or
                                    @($plan | Where-Object { $_.Port -in (@($app.Port) + $apiPorts) -and $_.State -ne 'ready' }).Count) { continue }
                                if (!(Get-HttpReady $app.Port '/status')) { continue }
                                try {
                                    Open-AndroidApp $adb $device $app
                                    $opened[$key] = $true
                                    Report-State "$($app.Folder) Android" 'opened'
                                } catch { Report-State "$($app.Folder) Android" $_.Exception.Message }
                            }
                        }
                    }
                } else { Report-State 'Android' 'waiting for one authorized device (ANDROID_SERIAL selects among multiple)' }
            } else { Report-State 'Android' 'adb.exe not installed; independent Web development continues' }
            if (!$Once) { Start-Sleep -Seconds 5 }
        } while (!$Once)
    } finally {
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') { Start-LiveDevelopment }
