#Requires -Version 7.2
param([switch]$Once)

# Native tools own application execution on demand. This file maintains shared connections,
# existing backend containers and native Watch, and observes application ownership.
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
    return 'CDP ready; open owned contexts on demand'
}

function Get-ComposeArguments {
    '--context'; 'bthwani-lenovo'; 'compose'; '--project-name'; 'bthwani-live'
    '--env-file'; 'infra/.env.live'; '-f'; 'infra/compose.yaml'
}

function Get-ComposeWatchArguments {
    Get-ComposeArguments
    'watch'; '--no-up'; '--prune=false'; 'identity'; 'dsh'; 'wlt'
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
    $tail = (Get-ComposeWatchArguments) -join ' '
    $native = @($related | Where-Object {
        $_.Name -ieq 'docker.exe' -and $_.ExecutablePath -ieq $Docker -and
        $_.ProcessId -gt 0 -and
        ([regex]::Match([string]$_.CommandLine, '^(?:"[^"]+"|\S+)\s+(.+)$').Groups[1].Value) -ceq $tail
    })
    if ($native.Count -ne 1) { return 'conflict' }
    if ($related.Count -eq 1) { return 'starting' }
    $plugin = @($related | Where-Object {
        $_.Name -ieq 'docker-compose.exe' -and $_.ExecutablePath -ieq $ComposePlugin -and
        $_.ProcessId -gt 0 -and $_.ProcessId -ne $native[0].ProcessId -and
        $_.ParentProcessId -eq $native[0].ProcessId -and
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
    [pscustomobject]@{
        Inventory = $null; InventoryKind = $null; PluginPath = $null
        Startup = $null; Watch = $null; NextProbe = [datetime]::MinValue
        Blocked = $false; State = 'not checked'
    }
}

function Update-ComposeSession($Session, $Processes, [string]$Docker) {
    if (!$Docker -or !(Test-Path -LiteralPath (Join-Path $root 'infra/.env.live') -PathType Leaf)) {
        $Session.State = 'Docker CLI or private live configuration unavailable'; return
    }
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
    # The observation slot owns both native read-only phases. Refresh the
    # selected plugin before each container inventory; never act on old selection.
    if ($Session.Inventory) {
        $job = $Session.Inventory
        $kind = $Session.InventoryKind
        if (!$job.Process.HasExited) {
            if (([datetime]::UtcNow - $job.Since).TotalSeconds -lt 15) { return }
            $job.Process.Kill($true)
            $job.Process.Dispose(); $Session.Inventory = $null
            $Session.InventoryKind = $null; $Session.PluginPath = $null
            $Session.State = 'Docker observation timed out'; $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15); return
        }
        $code = $job.Process.ExitCode
        $output = $job.Output.GetAwaiter().GetResult()
        $errorText = $job.ErrorRead.GetAwaiter().GetResult()
        $job.Process.Dispose(); $Session.Inventory = $null; $Session.InventoryKind = $null
        $Session.NextProbe = [datetime]::UtcNow.AddSeconds(15)
        if ($code -ne 0) {
            $Session.PluginPath = $null
            $Session.State = 'Docker observation unavailable'
            if ($errorText -match '(?i)permission denied|host key verification failed|host identification has changed|administratively prohibited' -or
                $errorText -notmatch '(?i)timed out|connection refused|connection reset|connection closed|broken pipe|network is unreachable|no route to host|connection aborted') {
                $Session.Blocked = $true; $Session.State = 'Docker observation rejected; inspect native CLI before restarting pnpm dev'
            }
            return
        }
        if ($kind -ceq 'plugin') {
            try { $Session.PluginPath = Read-ComposePluginPath $output }
            catch {
                $Session.PluginPath = $null; $Session.Blocked = $true
                $Session.State = 'Native Compose executable selection unverified'; return
            }
            $Session.Inventory = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','ps','--all','--format','json')) -Capture
            $Session.InventoryKind = 'containers'
            $Session.State = 'checking existing native containers'; return
        }
        if ($kind -cne 'containers' -or !$Session.PluginPath) {
            $Session.Blocked = $true; $Session.State = 'Invalid native Docker observation sequence'; return
        }
        try {
            $rows = @(($output -split '\r?\n') | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
            $plan = Get-ComposeStartPlan $rows (Join-Path $root 'infra')
        } catch { $Session.Blocked = $true; $Session.State = 'Invalid native Compose inventory'; return }
        $watchState = Get-ComposeWatchState $Processes $Docker $Session.PluginPath
        if ($watchState -in 'conflict','unverified') {
            $Session.State = 'conflicting or unverified Watch; no duplicate started'; return
        }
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
            if ($watchState -ne 'missing') { $Session.State = 'Watch active; stopped service requires native diagnosis'; return }
            $Session.Startup = Start-NativeCompose $Docker ((Get-ComposeArguments) + @('--profile','*','start','--wait','--wait-timeout','45') + $plan.Start)
            $Session.State = 'starting existing containers'; return
        }
        if ($plan.State -eq 'ready') {
            if ($watchState -eq 'missing' -and !$Session.Watch) {
                Write-Warning 'Watch --no-up monitors future edits; reconcile source changes missed while Watch was absent using the native owner procedure.'
                $Session.Watch = Start-NativeCompose $Docker (Get-ComposeWatchArguments)
                $Session.State = 'starting native Watch'
            } else { $Session.State = "containers ready; Watch $watchState" }
        }
        return
    }
    if ([datetime]::UtcNow -ge $Session.NextProbe) {
        $Session.PluginPath = $null
        $Session.Inventory = Start-NativeCompose $Docker @('--context','bthwani-lenovo','info','--format','{{json .ClientInfo.Plugins}}') -Capture
        $Session.InventoryKind = 'plugin'
        $Session.State = 'checking native Compose executable selection'
    }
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
    $forward = $null
    $compose = New-ComposeSession
    try {
        $reported = @{}
        function Report-State($Key, $Value) {
            if ($reported[$Key] -ne $Value) { Write-Host "$Key : $Value"; $reported[$Key] = $Value }
        }
        $selectedDevice = $env:ANDROID_SERIAL
        $sshBlocked = $false
        $nextForward = [datetime]::MinValue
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
            foreach ($app in $apps) {
                $state = Get-AppState $app $processes $listeners $node
                Report-State $app.Folder $state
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
            # Observe the native Chrome task; never open or focus a work surface implicitly.
            try {
                $browserState = Get-DevelopmentChromeObservation $browserConfig $processes $listeners $browserSession
                Report-State 'Development Web' $browserState
            } catch { Report-State 'Development Web' 'CDP unavailable; inspect the native Chrome task' }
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
            if (!$Once) { Start-Sleep -Seconds 5 }
        } while (!$Once)
    } finally {
        # Dispose process handles; do not stop healthy native runtimes.
        if ($forward) { $forward.Process.Dispose() }
        if ($compose.Inventory -and !$compose.Inventory.Process.HasExited) { $compose.Inventory.Process.Kill($true) }
        foreach ($job in @($compose.Inventory, $compose.Startup, $compose.Watch)) {
            if ($job) { $job.Process.Dispose() }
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
