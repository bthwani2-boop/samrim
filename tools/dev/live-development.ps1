#Requires -Version 7.2
param([switch]$Once)

# Native tools own application execution on demand. This file maintains shared connections,
# observes existing backend containers and application ownership, and admits the native Tilt scheduler.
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

# Bound the whole maintenance pass, not just one ADB command. Only the
# subprocess we start is disposable; never terminate the shared ADB server.
function Invoke-AndroidBridgeClient([string]$Adb, [string[]]$Arguments, [Diagnostics.Stopwatch]$Clock, [int]$BudgetMs) {
    $failed = [pscustomobject]@{ Success = $false; Lines = @() }
    if ($Clock.ElapsedMilliseconds -ge $BudgetMs) { return $failed }
    $info = [Diagnostics.ProcessStartInfo]::new($Adb)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    $client = [Diagnostics.Process]::Start($info)
    try {
        $output = $client.StandardOutput.ReadToEndAsync()
        $diagnostics = $client.StandardError.ReadToEndAsync()
        $remaining = [Math]::Max(0, $BudgetMs - $Clock.ElapsedMilliseconds)
        if (!$client.WaitForExit([int]$remaining)) { return $failed }
        $remaining = [Math]::Max(0, $BudgetMs - $Clock.ElapsedMilliseconds)
        if ($client.ExitCode -ne 0 -or
            ![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($output, $diagnostics), [int]$remaining) -or
            $Clock.ElapsedMilliseconds -ge $BudgetMs) { return $failed }
        [pscustomobject]@{ Success = $true; Lines = @($output.Result -split '\r?\n' | Where-Object { $_ }) }
    } finally {
        try {
            if (!$client.HasExited) { $client.Kill() }
        } catch [InvalidOperationException] {
            if (!$client.HasExited) { throw }
        } finally { $client.Dispose() }
    }
}

function Get-AppDefinitions {
    foreach ($folder in 'customer', 'merchant', 'captain', 'control-panel') {
        $directory = Join-Path $root "apps/$folder"
        $manifest = Get-Content (Join-Path $directory 'package.json') -Raw | ConvertFrom-Json
        $mobile = $folder -ne 'control-panel'
        $pattern = if ($mobile) { '^expo (start --dev-client --localhost --port (\d+))$' } else { '^vite (--host 127\.0\.0\.1 --port (\d+) --strictPort)$' }
        if ($manifest.scripts.dev -cnotmatch $pattern) { throw "Unexpected native dev invocation: $folder" }
        $arguments = $Matches[1]
        $port = [int]$Matches[2]
        $appId = if ($mobile) {
            (Get-Content (Join-Path $directory 'mobile.config.json') -Raw | ConvertFrom-Json).androidPackage
        }
        $cli = if ($mobile) { 'node_modules/expo/bin/cli' } else { 'node_modules/vite/bin/vite.js' }
        $child = $null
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
        # Expo's native cache reset does not change application ownership.
        # Allow only the documented cache flag, not arbitrary extra switches.
        $argumentsMatch = $invocation.Arguments -ceq $App.DevArguments -or
            ($App.Mobile -and $invocation.Arguments -ceq "$($App.DevArguments) --clear")
        if (!$invocation.Direct -or !$Node -or $process.ExecutablePath -ine $Node -or !$argumentsMatch) { return 'conflict' }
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
    [pscustomobject]@{ Process = $process; ErrorRead = $process.StandardError.ReadToEndAsync(); Confirmed = $false }
}

# A previously admitted transport can disappear without stderr (for example
# process termination). That is not evidence of an authorization denial.
# Explicit security failures always win; unknown startup failures fail closed.
function Get-ForwardExitDisposition([int]$ExitCode, [string]$Diagnostic, [bool]$Confirmed) {
    if ($Diagnostic -match '(?i)permission denied|access denied|unauthorized|forbidden|authentication failed|host key verification failed|host identification has changed|administratively prohibited|forwarding disabled') { return 'denied' }
    if ($ExitCode -eq 0 -or
        $Diagnostic -match '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted' -or
        ($Confirmed -and [string]::IsNullOrWhiteSpace($Diagnostic))) { return 'recover' }
    return 'unclassified'
}

function New-ForwardSession {
    [pscustomobject]@{ Owned = $null; Blocked = $false; NextAttempt = [datetime]::MinValue; State = 'not checked' }
}

function Update-ForwardSession($Session, $Processes, $Listeners, [string]$Ssh) {
    if ($Session.Owned -and $Session.Owned.Process.HasExited) {
        $previous = $Session.Owned
        $disposition = Get-ForwardExitDisposition $previous.Process.ExitCode ($previous.ErrorRead.GetAwaiter().GetResult()) $previous.Confirmed
        $previous.Process.Dispose()
        $Session.Owned = $null
        if ($disposition -ne 'recover') {
            $Session.Blocked = $true
            Write-Warning "SSH $disposition; inspect the native connection."
        }
        $Session.NextAttempt = if ($previous.Confirmed -and $disposition -eq 'recover') { [datetime]::UtcNow } else { [datetime]::UtcNow.AddSeconds(5) }
    }
    $Session.State = Get-ForwardState $Processes $Listeners $Ssh
    if ($Session.State -eq 'ready' -and $Session.Owned -and !$Session.Owned.Process.HasExited) {
        # Only the actual owned listener can establish recovery eligibility.
        $bound = @($Listeners | Where-Object LocalPort -in $apiPorts)
        if ($bound.Count -and @($bound | Where-Object OwningProcess -ne $Session.Owned.Process.Id).Count -eq 0) {
            $Session.Owned.Confirmed = $true
        }
    }
    if ($Session.State -ne 'missing' -or $Session.Owned -or $Session.Blocked -or [datetime]::UtcNow -lt $Session.NextAttempt) { return }
    if (!$Ssh) { $Session.State = 'ssh.exe not installed'; return }
    try { $Session.Owned = Start-Forward $Ssh }
    catch {
        $Session.Blocked = $true
        $Session.State = 'native launch failed; inspect executable and configuration'
    }
}
function Get-OwnerHealthReady([int]$Port) {
    try {
        # Observe only the admitted IPv4 listener's original health endpoint.
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 -SkipHttpErrorCheck -NoProxy -MaximumRedirection 0
        return ($response.StatusCode -eq 200)
    } catch { return $false }
}

# Native Windows Task Scheduler owns Chrome startup at logon and on demand.
function Get-DevelopmentChromeConfiguration($Operator) {
    $chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
    $developmentProfile = Join-Path $env:LOCALAPPDATA 'BThwani\Chrome-Development'
    $url = "http://localhost:$($Operator.Port)/"
    [pscustomobject]@{
        TaskName = 'BThwani-Chrome-Development'
        Executable = $chrome
        Profile = $developmentProfile
        Port = 9222
        Endpoint = 'http://127.0.0.1:9222'
        Url = $url
        Arguments = ('--remote-debugging-port=9222 --user-data-dir="{0}" --no-first-run --no-default-browser-check {1}' -f $developmentProfile,$url)
    }
}

function Get-DevelopmentChromeState($Config, $Task, $Processes, $Listeners, [int]$SessionId) {
    if (!$Task) { return 'task missing; explicit setup required' }
    if ($Task.Actions.Count -ne 1 -or
        $Task.Actions[0].Execute -ine $Config.Executable -or
        $Task.Actions[0].Arguments -cne $Config.Arguments -or
        $Task.Settings.MultipleInstances.ToString() -ne 'IgnoreNew' -or
        $Task.Principal.LogonType.ToString() -ne 'Interactive' -or
        $Task.State.ToString() -notin 'Ready', 'Running') { return 'conflict' }
    $bindings = @($Listeners | Where-Object LocalPort -eq $Config.Port)
    $pattern = '--user-data-dir=(?:"' + [regex]::Escape($Config.Profile) + '"|' +
        [regex]::Escape($Config.Profile) + ')(?:\s|$)'
    $owners = @($Processes | Where-Object {
        $_.Name -ieq 'chrome.exe' -and $_.CommandLine -notmatch '(?:^|\s)--type=' -and $_.CommandLine -match $pattern
    })
    if ($owners.Count -gt 1) { return 'conflict' }
    if (!$owners.Count) {
        if ($bindings.Count) { return 'conflict' }
        if ($Task.State.ToString() -eq 'Running') { return 'starting' }
        return 'missing'
    }
    $owner = $owners[0]
    $expected = '"' + $Config.Executable + '" ' + $Config.Arguments
    if ($owner.ExecutablePath -ine $Config.Executable -or $owner.SessionId -ne $SessionId -or
        $owner.CommandLine -cne $expected) { return 'conflict' }
    if (!$bindings.Count) { return 'starting' }
    if (@($bindings | Where-Object {
        $_.OwningProcess -ne $owner.ProcessId -or $_.LocalAddress -notin '127.0.0.1', '::1'
    }).Count -or !(@($bindings | Where-Object LocalAddress -eq '127.0.0.1').Count)) { return 'conflict' }
    return 'ready'
}

function Get-DevelopmentChromeObservation($Config, $Processes, $Listeners, [int]$SessionId) {
    $task = Get-ScheduledTask -TaskName $Config.TaskName -TaskPath '\' -ErrorAction SilentlyContinue
    $state = Get-DevelopmentChromeState $Config $task $Processes $Listeners $SessionId
    if ($state -ne 'ready') { return $state }
    $version = Invoke-RestMethod "$($Config.Endpoint)/json/version" -NoProxy -MaximumRedirection 0 -TimeoutSec 3
    if ($version.Browser -notmatch '^Chrome/' -or $version.webSocketDebuggerUrl -notmatch '^ws://127\.0\.0\.1:9222/devtools/browser/') {
        return 'CDP identity not confirmed'
    }
    return 'CDP ready; open owned pages on demand'
}

function Get-ComposeArguments {
    '--context'; 'bthwani-lenovo'; 'compose'; '--project-name'; 'bthwani-live'
    '--env-file'; 'infra/.env.live'; '-f'; 'infra/compose.yaml'
}

function Get-ComposeObservation($Rows, [string]$Directory) {
    $required = @('postgres','identity','dsh','wlt')
    $optional = @('mailpit','payment-mock')
    $rows = @($Rows | Where-Object { 'com.docker.compose.oneoff=True' -notin ($_.Labels -split ',') })
    foreach ($row in $rows) {
        if ($row.Project -cne 'bthwani-live' -or $row.Service -cnotin ($required + $optional) -or
            $row.Name -cne "bthwani-live-$($row.Service)-1" -or
            "com.docker.compose.project.working_dir=$Directory" -notin ($row.Labels -split ',') -or
            'com.docker.compose.oneoff=False' -notin ($row.Labels -split ',') -or
            @($rows | Where-Object Service -ceq $row.Service).Count -ne 1) {
            return 'conflicting native Compose inventory'
        }
    }
    $states = foreach ($service in ($required + $optional)) {
        $row = $rows | Where-Object Service -ceq $service
        $state = if (!$row) {
            if ($service -cin $required) { 'missing; explicit owner procedure required' } else { 'not provisioned' }
        } elseif ($row.State -eq 'running' -and $row.Health -eq 'healthy') { 'healthy' }
        elseif ($row.State -eq 'running' -and $row.Health -eq 'starting') { 'starting' }
        elseif ($row.State -eq 'running' -and !$row.Health -and $service -cin $optional) { 'running' }
        elseif ($row.State -eq 'restarting') { 'restarting; explicit diagnosis required' }
        elseif ($row.State -eq 'exited') { "exited ($($row.ExitCode)); explicit owner procedure required" }
        else { 'not ready; explicit diagnosis required' }
        "$service=$state"
    }
    return ($states -join '; ')
}

function Get-NativeDockerFailure([string]$Message) {
    if ($Message -match '(?i)permission denied|access denied|unauthorized|forbidden|authentication required|host key verification failed|host identification has changed|administratively prohibited') { return 'denied' }
    if ($Message -match '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted|unexpected EOF') { return 'transport' }
    return 'other'
}

function Get-ComposeConfigHashes([string]$Output) {
    $hashes = @{}
    foreach ($line in ($Output -split '\r?\n' | Where-Object { $_.Trim() })) {
        if ($line -cnotmatch '^([a-z-]+)\s+([a-f0-9]{64})$' -or $hashes.ContainsKey($Matches[1])) {
            throw 'Invalid native Compose configuration hash inventory'
        }
        $hashes[$Matches[1]] = $Matches[2]
    }
    if (@('postgres','identity','dsh','wlt','mailpit','payment-mock' | Where-Object { !$hashes.ContainsKey($_) }).Count -or $hashes.Count -ne 6) {
        throw 'Incomplete native Compose configuration hash inventory'
    }
    return $hashes
}

function Test-ComposeRowHash($Row, $Hashes) {
    return $Row -and $Hashes.ContainsKey($Row.Service) -and
        "com.docker.compose.config-hash=$($Hashes[$Row.Service])" -cin ($Row.Labels -split ',')
}

function Test-NativeComposeMutation($Processes) {
    return @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:up|start|stop|down|build|restart|rm|create|run|update)(?:\s|$)'
    }).Count -gt 0
}

# The single native scheduler owns saved source events and initial catch-up.
# Compose remains the effective configuration, build and container engine.
function Get-TiltArguments([string[]]$Services) {
    'up'; '--file'; (Join-Path $root 'infra/Tiltfile')
    '--host'; '127.0.0.1'; '--port'; '0'; '--stream=true'; '--port-forwards=false'
    '--'; $Services
}

function Test-LegacyComposeWatch($Processes) {
    return @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:watch|--watch)(?:\s|$)'
    }).Count -gt 0
}

function Read-TiltInvocation($Process, [string]$Tilt, [int]$LauncherPid) {
    if (!$Process -or !$Tilt -or $Process.Name -ine 'tilt.exe' -or
        $Process.ExecutablePath -ine $Tilt -or $Process.ParentProcessId -ne $LauncherPid) { return }
    $file = [regex]::Escape((Join-Path $root 'infra/Tiltfile'))
    $pattern = '^(?:"[^"]+"|\S+)\s+up --file (?:"'+$file+'"|'+$file+') --host 127\.0\.0\.1 --port 0 --stream=true --port-forwards=false -- (?<services>[a-z-]+(?: [a-z-]+)*)$'
    $match = [regex]::Match([string]$Process.CommandLine, $pattern)
    if (!$match.Success) { return }
    $services = @($match.Groups['services'].Value -split ' ')
    if (@($services | Where-Object { $_ -cnotin 'identity','dsh','wlt','payment-mock' }).Count -or
        @($services | Select-Object -Unique).Count -ne $services.Count) { return }
    $services
}

function Get-TiltSessionState($Processes, [string]$Tilt, [int]$LauncherPid, [int]$OwnedPid) {
    if (Test-LegacyComposeWatch $Processes) { return 'conflict' }
    $related = @($Processes | Where-Object Name -ieq 'tilt.exe')
    if (!$related.Count) { return 'missing' }
    if ($related.Count -ne 1 -or !$OwnedPid -or $related[0].ProcessId -ne $OwnedPid -or
        !@(Read-TiltInvocation $related[0] $Tilt $LauncherPid).Count) { return 'conflict' }
    return 'owned'
}

function Test-ScheduledOwnerAncestry($Processes, [string]$Tilt, [string]$Pwsh, [int]$WorkerPid, [string]$Service) {
    if (Test-LegacyComposeWatch $Processes) { return $false }
    $tilts = @($Processes | Where-Object Name -ieq 'tilt.exe')
    if ($tilts.Count -ne 1) { return $false }
    $scheduler = $tilts[0]
    $launchers = @($Processes | Where-Object ProcessId -eq $scheduler.ParentProcessId)
    if ($launchers.Count -ne 1) { return $false }
    $launcher = $launchers[0]
    if ($launcher.Name -ine 'pwsh.exe' -or $launcher.ExecutablePath -ine $Pwsh -or
        $launcher.CommandLine -cnotmatch '^(?:"[^"]+"|\S+)\s+-NoProfile -File tools[\\/]dev[\\/]live-development\.ps1$' -or
        $Service -cnotin @(Read-TiltInvocation $scheduler $Tilt $launcher.ProcessId)) { return $false }
    $seen = @{}
    $id = $WorkerPid
    while ($id -gt 0 -and !$seen.ContainsKey($id)) {
        if ($id -eq $scheduler.ProcessId) { return $true }
        $seen[$id] = $true
        $rows = @($Processes | Where-Object ProcessId -eq $id)
        if ($rows.Count -ne 1) { return $false }
        $id = $rows[0].ParentProcessId
    }
    return $false
}

function Start-NativeDevelopmentProcess([string]$Executable, [string[]]$Arguments, [switch]$Stream, [hashtable]$Environment = @{}) {
    $info = [Diagnostics.ProcessStartInfo]::new($Executable)
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    foreach ($key in $Environment.Keys) { $info.Environment[$key] = $Environment[$key] }
    $process = [Diagnostics.Process]::Start($info)
    [pscustomobject]@{
        Process = $process; Since = [datetime]::UtcNow
        Output = $(if ($Stream) { $process.StandardOutput.ReadLineAsync() } else { $process.StandardOutput.ReadToEndAsync() })
        ErrorRead = $(if ($Stream) { $process.StandardError.ReadLineAsync() } else { $process.StandardError.ReadToEndAsync() })
        Failure = ''; Enabled = $false
    }
}

function Read-NativeSchedulerDiagnostics($Scheduler) {
    foreach ($stream in 'Output','ErrorRead') {
        if (!$Scheduler.$stream) { continue }
        $reader = if ($stream -eq 'Output') { $Scheduler.Process.StandardOutput } else { $Scheduler.Process.StandardError }
        while ($Scheduler.$stream -and $Scheduler.$stream.IsCompleted) {
            $line = $Scheduler.$stream.GetAwaiter().GetResult()
            if ($null -eq $line) { $Scheduler.$stream = $null; break }
            if ($line -match '^Successfully loaded Tiltfile(?:\s|\()') { $Scheduler.Enabled = $true }
            $kind = Get-NativeDockerFailure $line
            if ($kind -eq 'denied' -or ($kind -eq 'transport' -and $Scheduler.Failure -ne 'denied')) {
                $Scheduler.Failure = $kind
            }
            if ($stream -eq 'Output') { [Console]::Out.WriteLine($line) }
            else { [Console]::Error.WriteLine($line) }
            $Scheduler.$stream = $reader.ReadLineAsync()
        }
    }
}

function Get-TiltServices($Rows, $Hashes) {
    foreach ($service in 'identity','dsh','wlt','payment-mock') {
        $row = @($Rows | Where-Object {
            $_.Service -ceq $service -and 'com.docker.compose.oneoff=False' -cin ($_.Labels -split ',')
        })
        if ($row.Count -eq 1 -and $row[0].ID -cmatch '^[a-f0-9]{64}$' -and
            $row[0].State -cin 'running','exited' -and (Test-ComposeRowHash $row[0] $Hashes)) { $service }
    }
}

function Test-OwnerUpdateInFlight($Processes) {
    return @($Processes | Where-Object {
        $_.Name -ieq 'pwsh.exe' -and $_.CommandLine -match '(?i)tools[\\/]dev[\\/]update-owner\.ps1'
    }).Count -gt 0
}

function New-ComposeSession {
    [pscustomobject]@{
        Inventory = $null; InventoryKind = $null; Rows = @()
        Scheduler = $null; Recover = $false; CanLaunch = $true
        NextProbe = [datetime]::MinValue; Blocked = $false; State = 'not checked'
    }
}

function Update-ComposeSession($Session, $Processes, [string]$Docker, [string]$Tilt) {
    if (!$Docker -or !(Test-Path -LiteralPath (Join-Path $root 'infra/.env.live') -PathType Leaf)) {
        $Session.State = 'Docker CLI or private live configuration unavailable'; return
    }
    if ($Session.Scheduler) {
        $scheduler = $Session.Scheduler
        Read-NativeSchedulerDiagnostics $scheduler
        if ($scheduler.Failure -eq 'denied') {
            $Session.Blocked = $true
            $Session.State = 'Native scheduler reported an authorization denial; inspect original CLI'
            if (!$scheduler.Process.HasExited) { $scheduler.Process.Kill($true) }
        } elseif ($scheduler.Failure -eq 'transport') { $Session.Recover = $true }
        if ($scheduler.Process.HasExited -and !$scheduler.ErrorRead -and !$scheduler.Output) {
            $code = $scheduler.Process.ExitCode
            $established = $scheduler.Enabled
            $transient = $Session.Recover -or $scheduler.Failure -eq 'transport'
            $scheduler.Process.Dispose(); $Session.Scheduler = $null
            if ($Session.Blocked) { return }
            if (!$established -and !$transient -and $code -ne 0) {
                $Session.Blocked = $true
                $Session.State = 'Native Tilt startup rejected; inspect original CLI'; return
            }
            $Session.Recover = $false
            $Session.NextProbe = if ($established) { [datetime]::UtcNow } else { [datetime]::UtcNow.AddSeconds(5) }
            $Session.State = 'Owned scheduler exited; fresh inventory required'
        }
    }
    if ($Session.Blocked) { return }
    if ($Session.Inventory) {
        $job = $Session.Inventory
        $kind = $Session.InventoryKind
        if (!$job.Process.HasExited) {
            if (([datetime]::UtcNow - $job.Since).TotalSeconds -lt 15) { return }
            $job.Process.Kill($true); $job.Process.Dispose()
            $Session.Inventory = $null; $Session.InventoryKind = $null
            $Session.State = 'Docker observation timed out'
            $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15); return
        }
        $code = $job.Process.ExitCode
        $output = $job.Output.GetAwaiter().GetResult()
        $errorText = $job.ErrorRead.GetAwaiter().GetResult()
        $job.Process.Dispose(); $Session.Inventory = $null; $Session.InventoryKind = $null
        $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15)
        if ($code -ne 0) {
            $failure = Get-NativeDockerFailure $errorText
            $Session.State = 'Docker observation unavailable; no mutation'
            if ($failure -eq 'denied') {
                $Session.Blocked = $true; $Session.State = 'Docker authorization denied; inspect native CLI'
                if ($Session.Scheduler -and !$Session.Scheduler.Process.HasExited) { $Session.Scheduler.Process.Kill($true) }
            } elseif ($failure -eq 'transport' -and $Session.Scheduler) { $Session.Recover = $true }
            return
        }
        $ownedPid = if ($Session.Scheduler -and !$Session.Scheduler.Process.HasExited) { $Session.Scheduler.Process.Id } else { 0 }
        $state = Get-TiltSessionState $Processes $Tilt $PID $ownedPid
        if ($kind -ceq 'containers') {
            try {
                $rows = @(($output -split '\r?\n') | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
                $Session.State = Get-ComposeObservation $rows (Join-Path $root 'infra')
            } catch { $Session.State = 'Invalid native Compose inventory; no mutation'; return }
            if ($Session.State -eq 'conflicting native Compose inventory') { return }
            $Session.State += "; Tilt $state"
            if ($state -eq 'owned') {
                if (!$Session.Scheduler.Enabled) { $Session.State += '; initializing' }
                if ($Session.Recover -and !(Test-NativeComposeMutation $Processes) -and
                    !(Test-OwnerUpdateInFlight $Processes)) {
                    # Only an admitted native readback after transport loss
                    # authorizes recovery of our own idle scheduler.
                    $Session.Scheduler.Process.Kill($true)
                    $Session.State += '; recovering owned scheduler after transport loss'
                }
                return
            }
            if ($state -ne 'missing' -or !$Session.CanLaunch -or $Session.Scheduler -or
                !$Tilt -or (Test-NativeComposeMutation $Processes) -or (Test-OwnerUpdateInFlight $Processes)) { return }
            $Session.Rows = $rows
            $Session.Inventory = Start-NativeDevelopmentProcess $Docker ((Get-ComposeArguments) + @('--profile','*','config','--hash','*'))
            $Session.InventoryKind = 'config'; return
        }
        if ($kind -ceq 'config') {
            try { $services = @(Get-TiltServices $Session.Rows (Get-ComposeConfigHashes $output)) }
            catch { $Session.State += '; configuration unverified; no mutation'; return }
            if (!$services.Count) { $Session.State += '; no admitted source-built services'; return }
            if ($state -ne 'missing' -or !$Session.CanLaunch -or !$Tilt -or
                (Test-NativeComposeMutation $Processes) -or (Test-OwnerUpdateInFlight $Processes)) { return }
            $Session.Scheduler = Start-NativeDevelopmentProcess $Tilt (Get-TiltArguments $services) -Stream -Environment @{
                DOCKER_CONTEXT='bthwani-lenovo'; DOCKER_HOST='ssh://bthwani-docker'
            }
            $Session.State += "; starting native Tilt ($($services -join ', '))"
            return
        }
        $Session.State = 'Invalid native observation sequence; no mutation'; return
    }
    if ([datetime]::UtcNow -ge $Session.NextProbe) {
        $Session.Inventory = Start-NativeDevelopmentProcess $Docker ((Get-ComposeArguments) + @('--profile','*','ps','--all','--no-trunc','--format','json'))
        $Session.InventoryKind = 'containers'
    }
}

# Complete fast native inventory phases in one bounded maintenance pass,
# rather than waiting a full app/device cycle between every CLI response.
# A slow remote command remains asynchronous; it cannot monopolize the loop.
function Invoke-ComposeMaintenance($Session, $Processes, [string]$Docker, [string]$Tilt) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $budgetMs = 3000
    do {
        Update-ComposeSession $Session $Processes $Docker $Tilt
        if (!$Session.Inventory -or $Session.Blocked) { return }
        $remaining = $budgetMs - $clock.ElapsedMilliseconds
        if ($remaining -le 0 -or !$Session.Inventory.Process.WaitForExit([int]$remaining)) { return }
        # Fresh process ownership at each completed native phase; no cached
        # inventory grants permission to start a mutating command.
        $Processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    } while ($clock.ElapsedMilliseconds -lt $budgetMs)
}

# Drain native scheduler pipes while idle, waking immediately on termination or
# denial instead of delaying recovery or filling a child's output buffers.
function Wait-LiveConnections($Compose) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = [int][Math]::Max(0, 5000 - $clock.ElapsedMilliseconds)
        if ($remaining -le 0) { return }
        $scheduler = $Compose.Scheduler
        if (!$scheduler) { Start-Sleep -Milliseconds $remaining; return }
        Read-NativeSchedulerDiagnostics $scheduler
        if ($scheduler.Process.HasExited -or $scheduler.Failure -eq 'denied') { return }
        $tasks = @($scheduler.Output, $scheduler.ErrorRead | Where-Object { $_ })
        if (!$tasks.Count) { Start-Sleep -Milliseconds $remaining; return }
        $remaining = [int][Math]::Max(0, 5000 - $clock.ElapsedMilliseconds)
        if ($remaining -le 0) { return }
        $null = [Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]$tasks, $remaining)
    } while ($true)
}
function Invoke-LiveConnections([switch]$Once) {
    $apps = @(Get-AppDefinitions)
    $mobileApps = @($apps | Where-Object Mobile)
    $ports = @($mobileApps.Port) + $apiPorts
    $browserConfig = Get-DevelopmentChromeConfiguration ($apps | Where-Object Folder -eq 'control-panel')
    $browserSession = (Get-Process -Id $PID).SessionId
    $allPorts = @($apps.Port) + $apiPorts + @($browserConfig.Port)
    if (@($allPorts | Select-Object -Unique).Count -ne $allPorts.Count) { throw 'Duplicate development port' }
    $adb = (Get-Command adb.exe -ErrorAction SilentlyContinue).Source
    $ssh = (Get-Command ssh.exe -ErrorAction SilentlyContinue).Source
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $docker = (Get-Command docker.exe -ErrorAction SilentlyContinue).Source
    $tilt = (Get-Command tilt.exe -ErrorAction SilentlyContinue).Source
    $forward = New-ForwardSession
    $compose = New-ComposeSession
    $compose.CanLaunch = !$Once
    try {
        $reported = @{}
        function Report-State($Key, $Value) {
            if ($reported[$Key] -ne $Value) { Write-Host "$Key : $Value"; $reported[$Key] = $Value }
        }
        $selectedDevice = $env:ANDROID_SERIAL

        do {
            # Never launch into ambiguous ownership. Transient inventory errors
            # defer only this iteration; no process is killed or replaced.
            try {
                $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
                Report-State 'Local process inventory' 'available'
            } catch {
                Report-State 'Local process inventory' 'unavailable; no ownership-dependent writes'
                if ($Once) { throw }
                Start-Sleep -Seconds 5
                continue
            }
            # Docker needs native process ownership, not application sockets,
            # Chrome, API health or ADB. Keep their observation independent.
            try {
                Invoke-ComposeMaintenance $compose $processes $docker $tilt
                Report-State 'Docker' $compose.State
            } catch {
                Report-State 'Docker' 'native integration failed; no new mutation'
            }
            try {
                $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -in $allPorts)
                Report-State 'Local listener inventory' 'available'
            } catch {
                Report-State 'Local listener inventory' 'unavailable; no listener-dependent writes'
                if ($Once) { throw }
                Wait-LiveConnections $compose
                continue
            }
            foreach ($app in $apps) {
                $state = Get-AppState $app $processes $listeners $node
                Report-State $app.Folder $state
            }
            # Maintain the one admitted native transport independently of Docker.
            Update-ForwardSession $forward $processes $listeners $ssh
            $forwardState = $forward.State
            Report-State 'Owner SSH' $forwardState
            # Observe the native Chrome task; never open or focus a work surface implicitly.
            try {
                $browserState = Get-DevelopmentChromeObservation $browserConfig $processes $listeners $browserSession
                Report-State 'Development Web' $browserState
            } catch { Report-State 'Development Web' 'CDP unavailable; inspect the native Chrome task' }

            # Health is observational and does not block starting independent apps.
            foreach ($port in $apiPorts) {
                Report-State "API $port" $(if ($forwardState -eq 'ready' -and (Get-OwnerHealthReady $port)) { 'HTTP 200' } else { 'unavailable' })
            }
            # Run Android maintenance last; failures must not delay this pass's
            # independent Compose or owner health work.
            if ($adb) {
                try {
                    $adbClock = [Diagnostics.Stopwatch]::StartNew()
                    $adbBudget = 4000
                    $inventory = Invoke-AndroidBridgeClient $adb @('devices') $adbClock $adbBudget
                    $device = if ($inventory.Success) { Get-AndroidDevice $inventory.Lines $selectedDevice }
                    if (!$inventory.Success) {
                        Report-State 'Android' 'ADB inventory unavailable'
                    } elseif (!$device) {
                        Report-State 'Android' 'waiting for authorized selected device'
                    } else {
                        if (!$selectedDevice) { $selectedDevice = $device }
                        Report-State 'Android' 'authorized device connected'
                        $listArgs = @('-s', $device, 'reverse', '--list')
                        $bindings = Invoke-AndroidBridgeClient $adb $listArgs $adbClock $adbBudget
                        if ($bindings.Success) {
                            $initialPlan = @(Get-ReversePlan $bindings.Lines $ports)
                            $needsReadback = $false
                            foreach ($item in $initialPlan) {
                                if ($item.State -ne 'missing') { continue }
                                $needsReadback = $true
                                $socket = "tcp:$($item.Port)"
                                $repair = Invoke-AndroidBridgeClient $adb @('-s', $device, 'reverse', '--no-rebind', $socket, $socket) $adbClock $adbBudget
                                # Reconcile any uncertain result through the native inventory
                                # before making another write; never retry it within this pass.
                                if (!$repair.Success) { break }
                            }
                            if ($needsReadback) {
                                $bindings = Invoke-AndroidBridgeClient $adb $listArgs $adbClock $adbBudget
                            }
                        }
                        if ($bindings.Success) {
                            foreach ($item in (Get-ReversePlan $bindings.Lines $ports)) {
                                Report-State "ADB $($item.Port)" $item.State
                            }
                        } else { Report-State 'ADB forwards' 'unavailable' }
                    }
                } catch { Report-State 'Android' 'ADB maintenance unavailable; inspect the native client' }
            } else { Report-State 'Android' 'adb.exe not installed; independent Web development continues' }
            if (!$Once) { Wait-LiveConnections $compose }
        } while (!$Once)
    } finally {
        # Dispose process handles; do not stop healthy native runtimes.
        if ($forward.Owned) { $forward.Owned.Process.Dispose() }
        if ($compose.Inventory -and !$compose.Inventory.Process.HasExited) { $compose.Inventory.Process.Kill($true) }
        if ($compose.Inventory) { $compose.Inventory.Process.Dispose() }
        if ($compose.Scheduler) {
            if (!$compose.Scheduler.Process.HasExited) { $compose.Scheduler.Process.Kill($true) }
            $compose.Scheduler.Process.Dispose()
        }
    }
}

function Start-LiveDevelopment([switch]$Once) {
    if (!$IsWindows) { throw 'The daily connected-device development environment is on Surface (Windows).' }
    $mutex = [Threading.Mutex]::new($false, 'Local\BThwaniSurfaceLiveDevelopment')
    $acquired = $false
    try {
        try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { Write-Host 'The live development connection session is already active.'; return }
        Invoke-LiveConnections -Once:$Once
    } finally {
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') { Start-LiveDevelopment -Once:$Once }
