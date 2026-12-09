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

# The native Compose configuration hash inventory owns service membership.
function Get-ComposeConfigHashes([string]$Output) {
    $hashes = @{}
    foreach ($line in ($Output -split '\r?\n' | Where-Object { $_.Trim() })) {
        if ($line -cnotmatch '^([a-z][a-z0-9-]*)\s+([a-f0-9]{64})$' -or $hashes.ContainsKey($Matches[1])) {
            throw 'Invalid native Compose configuration hash inventory'
        }
        $hashes[$Matches[1]] = $Matches[2]
    }
    if (!$hashes.Count) { throw 'Empty native Compose configuration hash inventory' }
    return $hashes
}

function Get-CanonicalComposeInventory($Rows, $Hashes, [string]$Directory) {
    $inventory = @{}
    foreach ($row in $Rows) {
        $labels = @($row.Labels -split ',')
        $oneoff = @($labels | Where-Object { $_ -clike 'com.docker.compose.oneoff=*' })
        if ($row.Project -cne 'bthwani-live' -or !$Hashes.ContainsKey($row.Service) -or
            "com.docker.compose.project.working_dir=$Directory" -cnotin $labels -or
            $oneoff.Count -ne 1 -or $oneoff[0] -cnotin 'com.docker.compose.oneoff=True','com.docker.compose.oneoff=False') {
            throw 'Conflicting native Compose inventory'
        }
        if ($oneoff[0] -ceq 'com.docker.compose.oneoff=True') { continue }
        if ($row.Name -cne "bthwani-live-$($row.Service)-1" -or $inventory.ContainsKey($row.Service) -or
            $row.ID -cnotmatch '^[a-f0-9]{64}$') {
            throw 'Conflicting native Compose inventory'
        }
        $inventory[$row.Service] = $row
    }
    return $inventory
}

# Recognize actual conflicting backend writers without a scheduler lifecycle.
function Test-ConflictingOwnerWriter($Processes) {
    return @($Processes | Where-Object {
        $command = [string]$_.CommandLine
        if ($_.Name -in 'docker.exe','docker-compose.exe') {
            $command -match '(?i)bthwani-live|infra[\\/]compose\.yaml' -and
                $command -match '(?:^|\s)(?:up|start|stop|down|build|restart|rm|create|run|update|watch|--watch)(?:\s|$)'
        } elseif ($_.Name -ieq 'pwsh.exe') {
            $command -match '(?i)tools[\\/]dev[\\/]update-owner\.ps1' -and
                $command -notmatch '(?i)^\s*(?:"[^"]*\\pwsh\.exe"|pwsh(?:\.exe)?)\s+-NoProfile\s+-File\s+(?:"(?:D:[\\/]samrim[\\/])?tools[\\/]dev[\\/]update-owner\.ps1"|(?:D:[\\/]samrim[\\/])?tools[\\/]dev[\\/]update-owner\.ps1)\s+-Service\s+(?:identity|dsh|wlt|payment-mock)\s+-Inspect\s*$'
        } elseif ($_.Name -ieq 'tilt.exe') {
            $command -match '(?i)samrim[\\/]infra[\\/]'
        }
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

# Compose selects the target and its dependency closure. An unrelated
# service's recreation, failure or orphan cannot block scoped admission.
function Get-ScopedOwnerAdmission([string]$Name, $Rows, $Hashes, [string]$Directory, $Contract) {
    $scope = @($Contract.Dependencies) + @($Name)
    $scopeHashes = @{}
    foreach ($key in $scope) {
        if (!$Hashes.ContainsKey($key)) { throw "Missing native configuration hash: $key" }
        $scopeHashes[$key] = $Hashes[$key]
    }
    $inventory = Get-CanonicalComposeInventory $Rows $scopeHashes $Directory
    foreach ($key in $scope) {
        $row = $inventory[$key]
        if (!$row -or "com.docker.compose.config-hash=$($scopeHashes[$key])" -cnotin ($row.Labels -split ',')) {
            throw "Missing or configuration-diverged existing service: $key"
        }
        if ($key -cne $Name) {
            if ($row.State -cne 'running' -or $row.Health -cne 'healthy') {
                throw "Dependency not healthy: $key"
            }
        } elseif ($row.State -cnotin 'running','exited' -or
            ($row.State -ceq 'running' -and $row.Health -cne 'healthy')) {
            throw "Target not in an admitted update state: $key"
        }
    }
    return $inventory
}

function Read-ScopedOwnerAdmission([string]$Name, $Contract) {
    $scope = @($Contract.Dependencies) + @($Name)
    $rows = @(Invoke-OwnerCompose (@('--profile','*','ps','--all','--no-trunc','--format','json') + $scope) |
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
    if (Test-ConflictingOwnerWriter $processes) {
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
