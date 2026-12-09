#Requires -Version 7.2
param([switch]$Once)

# Native tools own application execution on demand. This file maintains shared connections,
# observes existing backend containers and application ownership, and admits native Watch.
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

# Compose owns updates and initial convergence. Refused owners are never
# restarted on a timer; schema/data transitions remain explicitly scoped.
function Get-ComposeWatchArguments([string[]]$Services = @('identity','dsh','wlt'), [switch]$NoUp) {
    Get-ComposeArguments
    'watch'
    if ($NoUp) { '--no-up' }
    '--prune=false'
    $Services
}

# The selected executable comes from Docker's own CLI plugin inventory.
# Do not infer it from a process name, a directory convention or argv[0].
function Read-ComposePluginPath([string]$Json) {
    $plugins = ConvertFrom-Json -InputObject $Json -NoEnumerate
    if ($plugins -isnot [array]) { throw 'Invalid Docker client plugin inventory' }
    $selected = @($plugins | Where-Object { $_.Name -ceq 'compose' })
    if ($selected.Count -ne 1) { throw 'Docker Compose selection is absent or ambiguous' }
    $path = $selected[0].Path
    if ($path -isnot [string] -or !$path -or $selected[0].Err -or
        ![IO.Path]::IsPathFullyQualified($path) -or
        [IO.Path]::GetFileName($path) -ine 'docker-compose.exe' -or
        [IO.Path]::GetFullPath($path) -ine $path) {
        throw 'Invalid selected Docker Compose executable'
    }
    return $path
}

function Get-ComposeWatchState($Processes, [string]$Docker, [string]$ComposePlugin) {
    if (!$Docker -or !$ComposePlugin) { return 'unverified' }
    $related = @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:watch|--watch)(?:\s|$)'
    })
    if (!$related.Count) { return 'missing' }
    $tails = @(foreach ($services in @(@('identity'),@('identity','payment-mock'),@('identity','dsh'),@('identity','dsh','payment-mock'),@('identity','dsh','wlt'),@('identity','dsh','wlt','payment-mock'),@('payment-mock'))) {
        (Get-ComposeWatchArguments -Services $services) -join ' '
        (Get-ComposeWatchArguments -Services $services -NoUp) -join ' '
    })
    $native = @($related | Where-Object {
        $_.Name -ieq 'docker.exe' -and $_.ExecutablePath -ieq $Docker -and
        $_.ProcessId -gt 0 -and
        ([regex]::Match([string]$_.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value) -cin $tails
    })
    if ($native.Count -ne 1) { return 'conflict' }
    if ($related.Count -eq 1) { return 'starting' }
    $tail = [regex]::Match([string]$native[0].CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value
    $plugin = @($related | Where-Object {
        $_.Name -ieq 'docker-compose.exe' -and $_.ExecutablePath -ieq $ComposePlugin -and
        $_.ProcessId -gt 0 -and $_.ProcessId -ne $native[0].ProcessId -and
        $_.ParentProcessId -eq $native[0].ProcessId -and
        ([regex]::Match([string]$_.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value) -ceq $tail
    })
    if ($related.Count -eq 2 -and $plugin.Count -eq 1) { return 'ready' }
    return 'conflict'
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

function Start-NativeCompose($Docker, [string[]]$Arguments, [switch]$Capture, [switch]$Watch) {
    $info = [Diagnostics.ProcessStartInfo]::new($Docker)
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = [bool]($Capture -or $Watch)
    $info.RedirectStandardError = [bool]($Capture -or $Watch)
    foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::Start($info)
    [pscustomobject]@{
        Process = $process; Since = [datetime]::UtcNow
        Output = $(if ($Capture) { $process.StandardOutput.ReadToEndAsync() }
            elseif ($Watch) { $process.StandardOutput.ReadLineAsync() })
        ErrorRead = $(if ($Capture) { $process.StandardError.ReadToEndAsync() }
            elseif ($Watch) { $process.StandardError.ReadLineAsync() })
        Failure = ''; Enabled = $false
    }
}

function Get-NativeDockerFailure([string]$Message) {
    if ($Message -match '(?i)permission denied|access denied|unauthorized|forbidden|authentication required|host key verification failed|host identification has changed|administratively prohibited') { return 'denied' }
    if ($Message -match '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted|unexpected EOF') { return 'transport' }
    return 'other'
}

# Observe the native CLI lifecycle and forward both streams without retaining
# build logs. A process pair alone does not prove initial convergence finished.
# Compose v5 emits this line only after the native watcher starts.
function Read-NativeWatchDiagnostics($Watch) {
    foreach ($stream in 'Output','ErrorRead') {
        if (!$Watch.$stream) { continue }
        $reader = if ($stream -eq 'Output') { $Watch.Process.StandardOutput } else { $Watch.Process.StandardError }
        while ($Watch.$stream -and $Watch.$stream.IsCompleted) {
            $line = $Watch.$stream.GetAwaiter().GetResult()
            if ($null -eq $line) { $Watch.$stream = $null; break }
            if ($line -ceq 'Watch enabled') { $Watch.Enabled = $true }
            $kind = Get-NativeDockerFailure $line
            if ($kind -eq 'denied' -or ($kind -eq 'transport' -and $Watch.Failure -ne 'denied')) {
                $Watch.Failure = $kind
            }
            if ($stream -eq 'Output') { [Console]::Out.WriteLine($line) }
            else { [Console]::Error.WriteLine($line) }
            $Watch.$stream = $reader.ReadLineAsync()
        }
    }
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

function Get-ComposeWatchServices($Rows, $Hashes) {
    $regular = @($Rows | Where-Object { 'com.docker.compose.oneoff=True' -notin ($_.Labels -split ',') })
    # Native initial Up may start dependencies. Admit existing matching
    # resources only. Keep the independent mock available when an owner is absent.
    $db = $regular | Where-Object Service -ceq 'postgres'
    if ($db -and $db.State -ceq 'running' -and $db.Health -ceq 'healthy' -and (Test-ComposeRowHash $db $Hashes)) {
        foreach ($service in 'identity','dsh','wlt') {
            $row = $regular | Where-Object Service -ceq $service
            if (!$row -or $row.State -cnotin 'running','exited' -or !(Test-ComposeRowHash $row $Hashes)) { break }
            $service
        }
    }
    $mock = $regular | Where-Object Service -ceq 'payment-mock'
    if ($mock -and $mock.State -cin 'running','exited' -and (Test-ComposeRowHash $mock $Hashes)) { 'payment-mock' }
}

function Test-NativeComposeMutation($Processes) {
    return @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:up|start|stop|down|build|restart|rm|create|run|update)(?:\s|$)'
    }).Count -gt 0
}

function New-ComposeSession {
    [pscustomobject]@{
        Inventory = $null; InventoryKind = $null; PluginPath = $null; Rows = @()
        Watch = $null; WatchNoUp = $false; Fallback = $false; Recover = $false
        NextProbe = [datetime]::MinValue; Blocked = $false; State = 'not checked'
    }
}

function Update-ComposeSession($Session, $Processes, [string]$Docker) {
    if (!$Docker -or !(Test-Path -LiteralPath (Join-Path $root 'infra/.env.live') -PathType Leaf)) {
        $Session.State = 'Docker CLI or private live configuration unavailable'; return
    }
    if ($Session.Watch) {
        Read-NativeWatchDiagnostics $Session.Watch
        if ($Session.Watch.Failure -eq 'denied') {
            $Session.Blocked = $true
            $Session.State = 'Native Watch reported an authorization denial; inspect native CLI'
            if (!$Session.Watch.Process.HasExited) { $Session.Watch.Process.Kill($true) }
        } elseif ($Session.Watch.Failure -eq 'transport') {
            $Session.Recover = $true
        }
        if ($Session.Watch.Process.HasExited -and !$Session.Watch.ErrorRead -and !$Session.Watch.Output) {
            $code = $Session.Watch.Process.ExitCode
            $failure = $Session.Watch.Failure
            $enabled = $Session.Watch.Enabled
            $Session.Watch.Process.Dispose(); $Session.Watch = $null
            $Session.PluginPath = $null
            if ($Session.Blocked) { return }
            if ($enabled -or $code -eq 0 -or $failure -eq 'transport' -or $Session.Recover) {
                $Session.Fallback = $false
            } elseif (!$Session.WatchNoUp) {
                # Failed initial native convergence must not suppress future
                # edits or continuously retry a refused/failed owner.
                $Session.Fallback = $true
                Write-Warning 'Native initial convergence failed; resuming future source monitoring after readback.'
            } else {
                $Session.Blocked = $true
                $Session.State = 'Native Watch rejected future-edit monitoring; inspect native CLI'; return
            }
            $Session.Recover = $false
            $Session.State = 'Native Watch exited; checking current owner state before recovery'
            $Session.NextProbe = if ($enabled) { [datetime]::UtcNow } else { [datetime]::UtcNow.AddSeconds(5) }
        }
    }
    if ($Session.Blocked) { return }
    if ($Session.Inventory) {
        $job = $Session.Inventory
        $kind = $Session.InventoryKind
        if (!$job.Process.HasExited) {
            if (([datetime]::UtcNow - $job.Since).TotalSeconds -lt 15) { return }
            $job.Process.Kill($true)
            $job.Process.Dispose(); $Session.Inventory = $null
            $Session.InventoryKind = $null; $Session.PluginPath = $null
            $Session.State = 'Docker observation timed out'
            $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15); return
        }
        $code = $job.Process.ExitCode
        $output = $job.Output.GetAwaiter().GetResult()
        $errorText = $job.ErrorRead.GetAwaiter().GetResult()
        $job.Process.Dispose(); $Session.Inventory = $null; $Session.InventoryKind = $null
        $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15)
        if ($code -ne 0) {
            $Session.PluginPath = $null
            $failure = Get-NativeDockerFailure $errorText
            $Session.State = 'Docker observation unavailable; no mutation'
            if ($failure -eq 'denied') {
                $Session.Blocked = $true; $Session.State = 'Docker authorization denied; inspect native CLI'
                if ($Session.Watch -and !$Session.Watch.Process.HasExited) { $Session.Watch.Process.Kill($true) }
            } elseif ($failure -eq 'transport' -and $Session.Watch) { $Session.Recover = $true }
            return
        }
        if ($kind -ceq 'plugin') {
            try { $Session.PluginPath = Read-ComposePluginPath $output }
            catch { $Session.PluginPath = $null; $Session.State = 'Native Compose executable selection unverified'; return }
            $Session.Inventory = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','ps','--all','--format','json')) -Capture
            $Session.InventoryKind = 'containers'
            return
        }
        if ($kind -ceq 'containers' -and $Session.PluginPath) {
            try {
                $rows = @(($output -split '\r?\n') | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
                $Session.State = Get-ComposeObservation $rows (Join-Path $root 'infra')
            } catch { $Session.State = 'Invalid native Compose inventory; no mutation'; return }
            if ($Session.State -eq 'conflicting native Compose inventory') { return }
            $watchState = Get-ComposeWatchState $Processes $Docker $Session.PluginPath
            $observedWatch = if ($watchState -eq 'ready' -and $Session.Watch -and !$Session.Watch.Enabled) { 'converging' } else { $watchState }
            $Session.State += "; Watch $observedWatch"
            if ($Session.Recover -and $watchState -eq 'ready' -and $Session.Watch -and
                !(Test-NativeComposeMutation $Processes)) {
                # Only terminate our own native session after a successful
                # readback. Its next admission reconciles current source.
                $owned = @($Processes | Where-Object ProcessId -eq $Session.Watch.Process.Id)
                if ($owned.Count -eq 1 -and !$Session.Watch.Process.HasExited) {
                    $Session.Watch.Process.Kill($true)
                    $Session.State += '; recovering owned Watch after transport loss'
                }
                return
            }
            if ($watchState -ne 'missing' -or $Session.Watch -or (Test-NativeComposeMutation $Processes)) { return }
            $Session.Rows = $rows
            $Session.Inventory = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','config','--hash','*')) -Capture
            $Session.InventoryKind = 'config'
            return
        }
        if ($kind -ceq 'config' -and $Session.PluginPath) {
            try { $hashes = Get-ComposeConfigHashes $output; $services = @(Get-ComposeWatchServices $Session.Rows $hashes) }
            catch { $Session.State += '; configuration unverified; no mutation'; return }
            if (!$services.Count) { $Session.State += '; no admitted watch services'; return }
            if ((Get-ComposeWatchState $Processes $Docker $Session.PluginPath) -ne 'missing' -or
                (Test-NativeComposeMutation $Processes)) { return }
            # Never restart an already refused owner merely because a Watch
            # process disappeared. A valid subsequent save remains admitted.
            $unready = @($Session.Rows | Where-Object { $_.Service -cin $services -and ($_.State -cne 'running' -or ($_.Health -and $_.Health -cne 'healthy')) })
            $Session.WatchNoUp = $Session.Fallback -or $unready.Count -gt 0
            $Session.Watch = Start-NativeCompose $Docker (Get-ComposeWatchArguments -Services $services -NoUp:$Session.WatchNoUp) -Watch
            $Session.State += "; starting native Watch ($($services -join ', '))"
            if ($Session.WatchNoUp) { $Session.State += '; future edits only; scoped owner convergence required' }
            return
        }
        $Session.PluginPath = $null; $Session.State = 'Invalid native observation sequence; no mutation'
        return
    }
    if ([datetime]::UtcNow -ge $Session.NextProbe) {
        if ($Session.PluginPath) {
            $Session.Inventory = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','ps','--all','--format','json')) -Capture
            $Session.InventoryKind = 'containers'
        } else {
            $Session.Inventory = Start-NativeCompose $Docker @('--context','bthwani-lenovo','info','--format','{{json .ClientInfo.Plugins}}') -Capture
            $Session.InventoryKind = 'plugin'
        }
    }
}
# Complete fast native inventory phases in one bounded maintenance pass,
# rather than waiting a full app/device cycle between every CLI response.
# A slow remote command remains asynchronous; it cannot monopolize the loop.
function Invoke-ComposeMaintenance($Session, $Processes, [string]$Docker) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $budgetMs = 3000
    do {
        Update-ComposeSession $Session $Processes $Docker
        if (!$Session.Inventory -or $Session.Blocked) { return }
        $remaining = $budgetMs - $clock.ElapsedMilliseconds
        if ($remaining -le 0 -or !$Session.Inventory.Process.WaitForExit([int]$remaining)) { return }
        # Fresh process ownership at each completed native phase; no cached
        # inventory grants permission to start a mutating command.
        $Processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    } while ($clock.ElapsedMilliseconds -lt $budgetMs)
}

# Drain native Watch pipes while idle, waking immediately on termination or
# denial instead of delaying recovery or filling a child's output buffers.
function Wait-LiveConnections($Compose) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $remaining = [int][Math]::Max(0, 5000 - $clock.ElapsedMilliseconds)
        if ($remaining -le 0) { return }
        $watch = $Compose.Watch
        if (!$watch) { Start-Sleep -Milliseconds $remaining; return }
        Read-NativeWatchDiagnostics $watch
        if ($watch.Process.HasExited -or $watch.Failure -eq 'denied') { return }
        $tasks = @($watch.Output, $watch.ErrorRead | Where-Object { $_ })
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
    $forward = New-ForwardSession
    $compose = New-ComposeSession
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
                Invoke-ComposeMaintenance $compose $processes $docker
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
        if ($compose.Watch) { $compose.Watch.Process.Dispose() }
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
