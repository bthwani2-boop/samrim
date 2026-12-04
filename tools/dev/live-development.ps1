#Requires -Version 7.2
param([switch]$Once)

# Native pnpm/Expo/Next.js and Compose own the runtimes. This file integrates Surface launch,
# existing backend containers, native Watch, owner API forwards and Android reconnect.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$apiPorts = @(3211, 3212, 3213)
$maxAppLaunchAttempts = 3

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

function New-AppRecoveryState {
    [pscustomobject]@{ Failures = 0; NextAttempt = [datetime]::MinValue }
}

function Reset-AppRecoveryState($Recovery) {
    $Recovery.Failures = 0
    $Recovery.NextAttempt = [datetime]::MinValue
}

function Register-AppLaunchAttempt($Recovery, [datetime]$Now) {
    $Recovery.Failures++
    $delay = 5 * [Math]::Pow(2, $Recovery.Failures - 1)
    $Recovery.NextAttempt = $Now.AddSeconds($delay)
}

function Test-AppLaunchAllowed([string]$State, [bool]$LauncherActive, $Recovery, [datetime]$Now) {
    return ($State -eq 'missing' -and !$LauncherActive -and
        $Recovery.Failures -lt $maxAppLaunchAttempts -and $Now -ge $Recovery.NextAttempt)
}

function New-AndroidLaunchSession {
    [pscustomobject]@{ Device = $null; Opened = @{} }
}

function Set-AndroidLaunchDevice($Session, [string]$Device) {
    if ($Session.Device -cne $Device) {
        $Session.Opened.Clear()
        $Session.Device = $Device
    }
}

function Get-ComposeArguments {
    '--context'; 'bthwani-lenovo'; 'compose'; '--project-name'; 'bthwani-live'
    '--env-file'; 'infra/.env.live'; '-f'; 'infra/compose.yaml'
}

function Get-ComposeWatchArguments {
    Get-ComposeArguments
    'watch'; '--no-up'; '--prune=false'; 'identity'; 'dsh'; 'wlt'
}

function Get-ComposeWatchState($Processes, [string]$Docker) {
    $related = @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:watch|--watch)(?:\s|$)'
    })
    if (!$related.Count) { return 'missing' }
    $tail = (Get-ComposeWatchArguments) -join ' '
    $native = @($related | Where-Object {
        $_.Name -ieq 'docker.exe' -and $_.ExecutablePath -ieq $Docker -and
        ([regex]::Match([string]$_.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value) -ceq $tail
    })
    if ($native.Count -ne 1) { return 'conflict' }
    if ($related.Count -eq 1) { return 'starting' }
    $plugin = @($related | Where-Object {
        $_.Name -ieq 'docker-compose.exe' -and $_.ParentProcessId -eq $native[0].ProcessId -and
        ([regex]::Match([string]$_.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value) -ceq $tail
    })
    if ($related.Count -eq 2 -and $plugin.Count -eq 1) { return 'ready' }
    return 'conflict'
}

function Get-ComposeStartPlan($Rows, [string]$Directory) {
    $required = @('postgres','identity','dsh','wlt')
    $optional = @('mailpit','payment-mock')
    $rows = @($Rows | Where-Object { 'com.docker.compose.oneoff=True' -notin ($_.Labels -split ',') })
    $start = @()
    $waiting = $false
    foreach ($row in $rows) {
        if ($row.Project -cne 'bthwani-live' -or $row.Service -cnotin ($required + $optional) -or
            $row.Name -cne "bthwani-live-$($row.Service)-1" -or
            "com.docker.compose.project.working_dir=$Directory" -notin ($row.Labels -split ',') -or
            'com.docker.compose.oneoff=False' -notin ($row.Labels -split ',') -or
            @($rows | Where-Object Service -ceq $row.Service).Count -ne 1) {
            return [pscustomobject]@{ State = 'conflict'; Start = @() }
        }
        if ($row.State -eq 'running' -and $row.Health -eq 'healthy') { continue }
        if ($row.State -eq 'exited' -and $row.ExitCode -in 0,143) { $start += $row.Service; continue }
        if ($row.State -eq 'restarting' -or ($row.State -eq 'running' -and $row.Health -eq 'starting')) {
            $waiting = $true; continue
        }
        return [pscustomobject]@{ State = 'needs native diagnosis'; Start = @() }
    }
    if (@($required | Where-Object { $_ -cnotin $rows.Service }).Count) {
        return [pscustomobject]@{ State = 'missing provisioned container; explicit owner procedure required'; Start = @() }
    }
    if ($waiting) { return [pscustomobject]@{ State = 'waiting for native readiness'; Start = @() } }
    [pscustomobject]@{ State = $(if ($start.Count) { 'start' } else { 'ready' }); Start = $start }
}

function Start-NativeCompose($Docker, [string[]]$Arguments, [switch]$Capture) {
    $info = [Diagnostics.ProcessStartInfo]::new($Docker)
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = [bool]$Capture
    $info.RedirectStandardError = [bool]$Capture
    foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::Start($info)
    [pscustomobject]@{
        Process = $process; Since = [datetime]::UtcNow
        Output = $(if ($Capture) { $process.StandardOutput.ReadToEndAsync() })
        ErrorRead = $(if ($Capture) { $process.StandardError.ReadToEndAsync() })
    }
}

function New-ComposeSession {
    [pscustomobject]@{ Inventory = $null; Startup = $null; Watch = $null; NextProbe = [datetime]::MinValue; Blocked = $false; State = 'not checked' }
}

function Update-ComposeSession($Session, $Processes, [string]$Docker) {
    if (!$Docker -or !(Test-Path -LiteralPath (Join-Path $root 'infra/.env.live') -PathType Leaf)) {
        $Session.State = 'Docker CLI or private live configuration unavailable'; return
    }
    $watchState = Get-ComposeWatchState $Processes $Docker
    if ($Session.Watch -and $Session.Watch.Process.HasExited) {
        $Session.Watch.Process.Dispose(); $Session.Watch = $null
        $Session.Blocked = $true
        $Session.State = 'Watch exited; inspect native output and reconcile missed changes before restarting pnpm dev'
    }
    if ($Session.Startup) {
        if (!$Session.Startup.Process.HasExited) { $Session.State = 'starting existing containers'; return }
        $code = $Session.Startup.Process.ExitCode
        $Session.Startup.Process.Dispose(); $Session.Startup = $null
        if ($code -ne 0) {
            $Session.Blocked = $true; $Session.State = 'Compose start failed; inspect native output'; return
        }
        $Session.NextProbe = [datetime]::MinValue
    }
    if ($Session.Blocked) { return }
    if ($watchState -eq 'conflict') { $Session.State = 'conflicting Watch; no duplicate started'; return }
    if ($Session.Inventory) {
        $job = $Session.Inventory
        if (!$job.Process.HasExited) {
            if (([datetime]::UtcNow - $job.Since).TotalSeconds -lt 15) { return }
            # Read-only observation timed out. Do not terminate a mutating command.
            $job.Process.Kill($true)
            $job.Process.Dispose(); $Session.Inventory = $null
            $Session.State = 'Docker inventory timed out'; $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15); return
        }
        $code = $job.Process.ExitCode
        $output = $job.Output.GetAwaiter().GetResult()
        $errorText = $job.ErrorRead.GetAwaiter().GetResult()
        $job.Process.Dispose(); $Session.Inventory = $null
        $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15)
        if ($code -ne 0) {
            $Session.State = 'Docker inventory unavailable'
            if ($errorText -match '(?i)permission denied|host key verification failed|host identification has changed|administratively prohibited' -or
                $errorText -notmatch '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted') {
                $Session.Blocked = $true; $Session.State = 'Docker inventory rejected; inspect native CLI before restarting pnpm dev'
            }
            return
        }
        try {
            $rows = @(($output -split '\r?\n') | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
            $plan = Get-ComposeStartPlan $rows (Join-Path $root 'infra')
        } catch { $Session.Blocked = $true; $Session.State = 'Invalid native Compose inventory'; return }
        $Session.State = $plan.State
        if ($plan.State -in 'start','ready' -and $watchState -eq 'missing') {
            $mutations = @($Processes | Where-Object {
                $_.Name -in 'docker.exe','docker-compose.exe' -and
                $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
                $_.CommandLine -match '(?:^|\s)(?:up|start|stop|down|build|restart|rm|create)(?:\s|$)'
            })
            if ($mutations.Count) { $Session.State = 'Native Compose operation active; no competing mutation'; return }
        }
        if ($plan.State -eq 'start') {
            # Watch owns any in-flight recreation; never race it.
            if ($watchState -ne 'missing') { $Session.State = 'Watch active; stopped service requires native diagnosis'; return }
            $Session.Startup = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','start','--wait','--wait-timeout','45') + $plan.Start)
            $Session.State = 'starting existing containers'; return
        }
        if ($plan.State -eq 'ready') {
            if ($watchState -eq 'missing' -and !$Session.Watch) {
                # No initial build or replacement: ordinary startup reuses admitted
                # containers. Missed edits and incompatible SQL/config stay explicit.
                Write-Warning 'Watch --no-up monitors future edits; reconcile source changes missed while Watch was absent using the native owner procedure.'
                $Session.Watch = Start-NativeCompose $Docker (Get-ComposeWatchArguments)
                $Session.State = 'starting native Watch'
            } else { $Session.State = "containers ready; Watch $watchState" }
        }
        return
    }
    if ([datetime]::UtcNow -ge $Session.NextProbe) {
        $Session.Inventory = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','ps','--all','--format','json')) -Capture
    }
}
function Start-LiveDevelopment {
    if (!$IsWindows) { throw 'The daily connected-device development environment is on Surface (Windows).' }
    $apps = @(Get-AppDefinitions)
    $mobileApps = @($apps | Where-Object Mobile)
    $ports = @($mobileApps.Port) + $apiPorts
    $allPorts = @($apps.Port) + $apiPorts
    if (@($allPorts | Select-Object -Unique).Count -ne $allPorts.Count) { throw 'Duplicate development port' }
    $adb = (Get-Command adb.exe -ErrorAction SilentlyContinue).Source
    $ssh = (Get-Command ssh.exe -ErrorAction SilentlyContinue).Source
    $pnpm = (Get-Command pnpm.cmd -ErrorAction Stop).Source
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $docker = (Get-Command docker.exe -ErrorAction SilentlyContinue).Source
    $mutex = [Threading.Mutex]::new($false, 'Local\BThwaniSurfaceLiveDevelopment')
    $acquired = $false
    $launchers = @{}
    $forward = $null
    $compose = New-ComposeSession
    try {
        try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { Write-Host 'The live development connection session is already active.'; return }
        $reported = @{}
        function Report-State($Key, $Value) {
            if ($reported[$Key] -ne $Value) { Write-Host "$Key : $Value"; $reported[$Key] = $Value }
        }
        $recovery = @{}
        foreach ($app in $apps) { $recovery[$app.Folder] = New-AppRecoveryState }
        $android = New-AndroidLaunchSession
        $selectedDevice = $env:ANDROID_SERIAL
        $sshBlocked = $false
        $nextForward = [datetime]::MinValue
        $browserOpened = $false
        do {
            # Never launch into ambiguous ownership. Transient inventory errors
            # defer only this iteration; no process is killed or replaced.
            try {
                $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
                $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -in $allPorts)
                Report-State 'Local process inventory' 'available'
            } catch {
                Report-State 'Local process inventory' 'unavailable; no ownership-dependent writes'
                if ($Once) { throw }
                Start-Sleep -Seconds 5
                continue
            }
            $states = @{}
            foreach ($app in $apps) {
                $key = $app.Folder
                $state = Get-AppState $app $processes $listeners $node
                $states[$key] = $state
                Report-State $key $state
                $launcher = $launchers[$key]
                if ($launcher -and $launcher.HasExited) {
                    $launcher.Dispose()
                    $launchers.Remove($key)
                    $launcher = $null
                }
                if ($state -eq 'ready') {
                    Reset-AppRecoveryState $recovery[$key]
                    Report-State "$key startup" 'ready'
                }
                if (Test-AppLaunchAllowed $state ([bool]$launcher) $recovery[$key] ([datetime]::UtcNow)) {
                    Register-AppLaunchAttempt $recovery[$key] ([datetime]::UtcNow)
                    try {
                        $launchers[$key] = Start-Process -FilePath $pnpm -ArgumentList @('--filter', $app.Name, 'run', 'dev') -WorkingDirectory $root -PassThru
                        Report-State "$key startup" 'native launch requested'
                    } catch {
                        Report-State "$key startup" 'native launch failed; bounded retry; inspect native output'
                    }
                }
                if ($state -eq 'missing' -and !$launchers[$key] -and $recovery[$key].Failures -ge $maxAppLaunchAttempts) {
                    Report-State "$key startup" 'startup attempts exhausted; inspect native pnpm output'
                }
            }
            # Maintain one admitted SSH forward. Never retry a known security,
            # authentication, host-key or otherwise unclassified denial.
            if ($forward -and $forward.Process.HasExited) {
                $errorText = $forward.ErrorRead.GetAwaiter().GetResult()
                if ($errorText -match '(?i)permission denied|host key verification failed|host identification has changed|administratively prohibited|forwarding disabled' -or
                    ($forward.Process.ExitCode -ne 0 -and $errorText -notmatch '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted')) {
                    $sshBlocked = $true
                    Write-Warning 'SSH blocked by a non-transient or unclassified error; inspect the native connection.'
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
                        Report-State 'Owner SSH startup' 'native launch failed; inspect executable and configuration'
                    }
                } else { Report-State 'Owner SSH startup' 'ssh.exe not installed' }
            }
            # Chrome is independent of Android and backend readiness. Reuse the
            # existing authorized profile, without creating another profile.
            if (!$browserOpened -and $states['control-panel'] -eq 'ready') {
                try {
                    Open-OperatorWeb ($apps | Where-Object Folder -eq 'control-panel')
                    $browserOpened = $true
                    Report-State 'Operator Web' 'Chrome profile opened'
                } catch { Report-State 'Operator Web' $_.Exception.Message }
            }
            if ($adb) {
                $deviceLines = @(& $adb devices 2>$null)
                $device = if ($LASTEXITCODE -eq 0) { Get-AndroidDevice $deviceLines $selectedDevice }
                Set-AndroidLaunchDevice $android $device
                if ($device) {
                    if (!$selectedDevice) { $selectedDevice = $device }
                    Report-State 'Android' 'authorized device connected'
                    $lines = @(& $adb -s $device reverse --list 2>$null)
                    if ($LASTEXITCODE -eq 0) {
                        $initialPlan = @(Get-ReversePlan $lines $ports)
                        # Re-establish only missing forwards. A conflict is not
                        # permission to replace another owner's binding.
                        foreach ($app in $mobileApps) {
                            if ($states[$app.Folder] -ne 'ready' -or @($initialPlan | Where-Object { $_.Port -in (@($app.Port) + $apiPorts) -and $_.State -ne 'ready' }).Count) {
                                $android.Opened.Remove($app.Folder)
                            }
                        }
                        foreach ($item in $initialPlan) {
                            if ($item.State -eq 'missing') {
                                & $adb -s $device reverse --no-rebind "tcp:$($item.Port)" "tcp:$($item.Port)" 2>$null | Out-Null
                            }
                        }
                        $lines = @(& $adb -s $device reverse --list 2>$null)
                        if ($LASTEXITCODE -eq 0) {
                            $plan = @(Get-ReversePlan $lines $ports)
                            foreach ($item in $plan) { Report-State "ADB $($item.Port)" $item.State }
                            foreach ($app in $mobileApps) {
                                if ($android.Opened[$app.Folder] -or $states[$app.Folder] -ne 'ready' -or
                                    @($plan | Where-Object { $_.Port -in (@($app.Port) + $apiPorts) -and $_.State -ne 'ready' }).Count) { continue }
                                if (!(Get-HttpReady $app.Port '/status')) { continue }
                                try {
                                    Open-AndroidApp $adb $device $app
                                    $android.Opened[$app.Folder] = $true
                                    Report-State "$($app.Folder) Android" 'opened'
                                } catch { Report-State "$($app.Folder) Android" $_.Exception.Message }
                            }
                        } else {
                            $android.Opened.Clear()
                            Report-State 'ADB forwards' 'unavailable'
                        }
                    } else {
                        $android.Opened.Clear()
                        Report-State 'ADB forwards' 'unavailable'
                    }
                } else { Report-State 'Android' 'waiting for authorized selected device' }
            } else { Report-State 'Android' 'adb.exe not installed; independent Web development continues' }
            # Native Compose commands run independently of app/SSH/ADB startup.
            try {
                Update-ComposeSession $compose $processes $docker
                Report-State 'Docker' $compose.State
            } catch {
                $compose.Blocked = $true
                Report-State 'Docker' 'native integration failed; inspect native CLI'
            }
            # Health is observational and does not block starting independent apps.
            foreach ($port in $apiPorts) {
                Report-State "API $port" $(if ($forwardState -eq 'ready' -and (Get-HttpReady $port '/health')) { 'HTTP 200' } else { 'unavailable' })
            }
            if (!$Once) { Start-Sleep -Seconds 5 }
        } while (!$Once)
    } finally {
        # Dispose process handles; do not stop healthy native runtimes.
        foreach ($handle in $launchers.Values) { $handle.Dispose() }
        if ($forward) { $forward.Process.Dispose() }
        if ($compose.Inventory -and !$compose.Inventory.Process.HasExited) { $compose.Inventory.Process.Kill($true) }
        foreach ($job in @($compose.Inventory, $compose.Startup, $compose.Watch)) {
            if ($job) { $job.Process.Dispose() }
        }
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') { Start-LiveDevelopment }
