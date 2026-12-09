#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('identity','dsh','wlt','payment-mock')][string]$Service,
    [switch]$Inspect
)

# Explicit native service update. No scheduler or connection-launcher dependency.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))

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

function Test-ComposeWatchConflict($Processes) {
    return @($Processes | Where-Object {
        $_.Name -in 'docker.exe','docker-compose.exe' -and
        $_.CommandLine -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
        $_.CommandLine -match '(?:^|\s)(?:watch|--watch)(?:\s|$)'
    }).Count -gt 0
}

function Test-OwnerUpdateInFlight($Processes) {
    return @($Processes | Where-Object {
        $_.Name -ieq 'pwsh.exe' -and $_.CommandLine -match '(?i)tools[\\/]dev[\\/]update-owner\.ps1'
    }).Count -gt 0
}

# Native Compose owns the image reference and dependency graph.
function Get-ScopedOwnerContract([string]$Name, $Model) {
    # The native, service-filtered Compose model already contains its
    # dependency closure. Do not reconstruct or traverse a second graph.
    $services = $Model.services
    if (!$services -or !$services.Contains($Name)) { throw 'Missing native owner contract' }
    $target = $services[$Name]
    if (!$target.build -or $target.image -cnotmatch '^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*$') {
        throw 'Expected an explicit source-built owner image'
    }
    foreach ($service in $services.Values) {
        foreach ($dep in $service.depends_on.Keys) {
            $relation = $service.depends_on[$dep]
            if (!$services.Contains($dep) -or $relation.condition -cne 'service_healthy' -or $relation.required -ne $true) {
                throw 'Native owner dependencies must be present, required and healthy'
            }
        }
    }
    [pscustomobject]@{ Image = $target.image; Dependencies = @($services.Keys | Where-Object { $_ -cne $Name } | Sort-Object) }
}

function Read-ScopedOwnerContract([string]$Name) {
    # Compose performs selection and dependency validation. The effective
    # model stays local and in memory; never display its environment values.
    $raw = Invoke-OwnerCompose @('--profile','*','config','--no-env-resolution','--format','json',$Name)
    try { $model = ($raw -join [char]10) | ConvertFrom-Json -AsHashtable }
    catch { throw 'Invalid native owner configuration model' }
    Get-ScopedOwnerContract $Name $model
}

function Get-ScopedOwnerAdmission([string]$Name, $Rows, $Hashes, [string]$Directory, $Contract) {
    if ((Get-ComposeObservation $Rows $Directory) -eq 'conflicting native Compose inventory') {
        throw 'Conflicting native Compose inventory'
    }
    $regular = @($Rows | Where-Object { 'com.docker.compose.oneoff=True' -notin ($_.Labels -split ',') })
    $admitted = @{}
    foreach ($key in (@($Contract.Dependencies) + @($Name))) {
        $row = @($regular | Where-Object Service -ceq $key)
        if ($row.Count -ne 1 -or !(Test-ComposeRowHash $row[0] $Hashes) -or
            $row[0].ID -cnotmatch '^[a-f0-9]{64}$') {
            throw "Missing or configuration-diverged existing service: $key"
        }
        if ($key -cne $Name) {
            if ($row[0].State -cne 'running' -or $row[0].Health -cne 'healthy') {
                throw "Dependency not healthy: $key"
            }
        } elseif ($row[0].State -cnotin 'running','exited' -or
            ($row[0].State -ceq 'running' -and $row[0].Health -cne 'healthy')) {
            throw "Target not in an admitted update state: $key"
        }
        $admitted[$key] = $row[0]
    }
    return $admitted
}

function Read-ScopedOwnerAdmission([string]$Name, $Contract) {
    $rows = @(Invoke-OwnerCompose @('--profile','*','ps','--all','--no-trunc','--format','json') |
        Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
    $hashes = Get-ComposeConfigHashes ((Invoke-OwnerCompose @('--profile','*','config','--hash','*')) -join [char]10)
    Get-ScopedOwnerAdmission $Name $rows $hashes (Join-Path $root 'infra') $Contract
}

function Invoke-OwnerCompose([string[]]$Arguments) {
    $output = & $docker @(Get-ComposeArguments) @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Native Compose $($Arguments[0]) failed ($LASTEXITCODE)" }
    $output
}

function Read-ScopedOwnerManifest([string]$Reference, [switch]$Image) {
    $arguments = if ($Image) {
        @('image','inspect','--platform','linux/amd64',$Reference,'--format','{{.Id}}')
    } else {
        @('inspect',$Reference,'--format','{{.ImageManifestDescriptor.digest}}')
    }
    $value = & $docker --context bthwani-lenovo @arguments
    if ($LASTEXITCODE -ne 0 -or @($value).Count -ne 1 -or $value -cnotmatch '^sha256:[a-f0-9]{64}$') {
        throw 'Native platform manifest unverified'
    }
    return $value
}

function Assert-ScopedOwnerUnchanged($Before, $After) {
    foreach ($key in $Before.Keys) {
        if (!$After.ContainsKey($key) -or $Before[$key].ID -cne $After[$key].ID -or
            (Compare-Object @($Before[$key].Labels -split ',' | Sort-Object) @($After[$key].Labels -split ',' | Sort-Object) -CaseSensitive) -or
            $Before[$key].State -cne $After[$key].State -or $Before[$key].Health -cne $After[$key].Health) {
            throw "Owner admission changed during update: $key"
        }
    }
}

# Coordinate the actual shared Compose writer, never the application/transport session.
function Assert-ScopedOwnerWriter([string]$Name) {
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object ProcessId -ne $PID)
    if ((Test-ComposeWatchConflict $processes) -or (Test-NativeComposeMutation $processes) -or
        (Test-OwnerUpdateInFlight $processes) -or
        @($processes | Where-Object { $_.Name -ieq 'tilt.exe' -and $_.CommandLine -match 'samrim[\\/]infra[\\/]' }).Count) {
        throw 'Conflicting live writer; coordinate the actual owner handoff'
    }
}

function Invoke-ScopedOwnerUpdate([string]$Name, [switch]$InspectOnly) {
    $modelPath = Join-Path $root 'infra/compose.yaml'
    $modelHash = (Get-FileHash -LiteralPath $modelPath -Algorithm SHA256).Hash
    $contract = Read-ScopedOwnerContract $Name
    $before = Read-ScopedOwnerAdmission $Name $contract
    $prior = Read-ScopedOwnerManifest $before[$Name].ID
    $tag = $contract.Image
    function Confirm-OwnerModel {
        if ((Get-FileHash -LiteralPath $modelPath -Algorithm SHA256).Hash -cne $modelHash) {
            throw 'Native Compose source changed during owner update'
        }
    }
    Confirm-OwnerModel
    if ($InspectOnly) {
        [pscustomobject]@{ Service=$Name; Container=$before[$Name].ID; Manifest=$prior; State=$before[$Name].State; Health=$before[$Name].Health; Dependencies=@($before.Keys | Where-Object { $_ -cne $Name } | Sort-Object) }
        return
    }

    Assert-ScopedOwnerWriter $Name
    Invoke-OwnerCompose @('build',$Name) | Out-Host
    Confirm-OwnerModel
    $candidate = Read-ScopedOwnerManifest $tag -Image
    if ($candidate -ceq $prior) {
        if ($before[$Name].State -cne 'running') { throw 'Unchanged refused owner is not restarted automatically' }
        Assert-ScopedOwnerUnchanged $before (Read-ScopedOwnerAdmission $Name $contract)
        Write-Host "$Name already serves the current platform manifest"
        return
    }

    switch ($Name) {
        'payment-mock' {
            & node (Join-Path $root 'tests/infra/payment-mock/smoke.mjs')
            if ($LASTEXITCODE -ne 0) { throw 'Payment Mock native smoke failed; no replacement' }
        }
        'dsh' { Invoke-OwnerCompose @('run','--rm','--no-deps','--pull','never','-T',$Name,'-mode','verify-development-db') | Out-Host }
        default { Invoke-OwnerCompose @('run','--rm','--no-deps','--pull','never','-T',$Name,'verify-development-db') | Out-Host }
    }

    Confirm-OwnerModel
    Assert-ScopedOwnerWriter $Name
    Assert-ScopedOwnerUnchanged $before (Read-ScopedOwnerAdmission $Name $contract)
    if ((Read-ScopedOwnerManifest $tag -Image) -cne $candidate) { throw 'Candidate platform manifest changed before replacement' }
    Invoke-OwnerCompose @('up','-d','--no-build','--no-deps','--pull','never','--wait',$Name) | Out-Host
    Confirm-OwnerModel
    $after = Read-ScopedOwnerAdmission $Name $contract
    if ($after[$Name].State -cne 'running' -or $after[$Name].Health -cne 'healthy' -or
        (Read-ScopedOwnerManifest $after[$Name].ID) -cne $candidate) {
        throw 'Candidate serving readback failed'
    }
    foreach ($key in $before.Keys | Where-Object { $_ -cne $Name }) {
        if ($after[$key].ID -cne $before[$key].ID) { throw "Unrelated dependency replaced: $key" }
    }
    Write-Host "$Name serving verified candidate $candidate"
}

if ($MyInvocation.InvocationName -ne '.') {
    if (!$IsWindows) { throw 'The canonical connected development environment is on Surface' }
    $docker = (Get-Command docker.exe -ErrorAction Stop).Source
    Push-Location -LiteralPath $root
    try {
        if ($Inspect) {
            Invoke-ScopedOwnerUpdate $Service -InspectOnly
        } else {
            $mutex = [Threading.Mutex]::new($false, 'Local\BThwaniSurfaceOwnerUpdate')
            $held = $false
            try {
                try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] {
                    $held = $true
                    throw 'Previous owner transition interrupted; reconcile actual effects'
                }
                if (!$held) { throw 'Another explicit owner transition is active' }
                Invoke-ScopedOwnerUpdate $Service
            } finally {
                if ($held) { $mutex.ReleaseMutex() }
                $mutex.Dispose()
            }
        }
    } finally { Pop-Location }
}
