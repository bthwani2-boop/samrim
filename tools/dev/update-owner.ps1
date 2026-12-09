#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('identity','dsh','wlt','payment-mock')][string]$Service,
    [switch]$Inspect,
    [switch]$Scheduled
)

# The scoped source-update procedure uses the same native environment and
# observation functions as the connection launcher. No data/configuration
# transition or second source watcher is implemented here.
. (Join-Path $PSScriptRoot 'live-development.ps1')

function Get-ScopedOwnerAdmission([string]$Name, $Rows, $Hashes, [string]$Directory) {
    if ((Get-ComposeObservation $Rows $Directory) -eq 'conflicting native Compose inventory') {
        throw 'Conflicting native Compose inventory'
    }
    $regular = @($Rows | Where-Object { 'com.docker.compose.oneoff=True' -notin ($_.Labels -split ',') })
    $dependencies = switch ($Name) {
        'identity' { 'postgres' }
        'dsh' { 'postgres'; 'identity' }
        'wlt' { 'postgres'; 'identity'; 'dsh' }
        'payment-mock' {}
        default { throw 'Unknown scoped source-built service' }
    }
    $admitted = @{}
    foreach ($key in (@($dependencies) + @($Name))) {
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

function Read-ScopedOwnerAdmission([string]$Name) {
    $rows = @(Invoke-OwnerCompose @('--profile','*','ps','--all','--no-trunc','--format','json') |
        Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
    $hashes = Get-ComposeConfigHashes ((Invoke-OwnerCompose @('--profile','*','config','--hash','*')) -join [char]10)
    Get-ScopedOwnerAdmission $Name $rows $hashes (Join-Path $root 'infra')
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

function Assert-ScopedOwnerWriter([string]$Name, [switch]$FromScheduler) {
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    if ((Test-LegacyComposeWatch $processes) -or (Test-NativeComposeMutation $processes) -or
        (Test-OwnerUpdateInFlight @($processes | Where-Object ProcessId -ne $PID))) {
        throw 'Conflicting live writer; coordinate the actual owner handoff'
    }
    if ($FromScheduler) {
        $tilt = (Get-Command tilt.exe -ErrorAction Stop).Source
        $pwsh = (Get-Process -Id $PID).Path
        if (!(Test-ScheduledOwnerAncestry $processes $tilt $pwsh $PID $Name)) {
            throw 'Native Tilt writer ancestry not admitted'
        }
        $scheduler = $processes | Where-Object Name -ieq 'tilt.exe'
        $owner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        foreach ($row in @($scheduler, ($processes | Where-Object ProcessId -eq $scheduler.ParentProcessId))) {
            $identity = Invoke-CimMethod -InputObject $row -MethodName GetOwner
            if ($identity.ReturnValue -ne 0 -or "$($identity.Domain)\$($identity.User)" -ine $owner) {
                throw 'Native scheduler account not admitted'
            }
        }
        return
    }
    if (@($processes | Where-Object {
        ($_.Name -eq 'pwsh.exe' -and $_.ProcessId -ne $PID -and $_.CommandLine -match ' -File tools[\\/]dev[\\/]live-development\.ps1(?:\s|$)') -or
        $_.Name -eq 'tilt.exe'
    }).Count) {
        throw 'Conflicting live writer; coordinate the actual owner handoff'
    }
}
function Invoke-ScopedOwnerUpdate([string]$Name, [switch]$InspectOnly, [switch]$FromScheduler) {
    $before = Read-ScopedOwnerAdmission $Name
    $prior = Read-ScopedOwnerManifest $before[$Name].ID
    $tag = if ($Name -eq 'payment-mock') { 'bthwani/payment-mock:dev' } else { "bthwani/${Name}:live" }
    if ($InspectOnly) {
        [pscustomobject]@{ Service=$Name; Container=$before[$Name].ID; Manifest=$prior; State=$before[$Name].State; Health=$before[$Name].Health; Dependencies=@($before.Keys | Where-Object { $_ -cne $Name } | Sort-Object) }
        return
    }

    Assert-ScopedOwnerWriter $Name -FromScheduler:$FromScheduler
    Invoke-OwnerCompose @('build',$Name) | Out-Host
    $candidate = Read-ScopedOwnerManifest $tag -Image
    if ($candidate -ceq $prior) {
        if ($before[$Name].State -cne 'running') { throw 'Unchanged refused owner is not restarted automatically' }
        Assert-ScopedOwnerUnchanged $before (Read-ScopedOwnerAdmission $Name)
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

    Assert-ScopedOwnerWriter $Name -FromScheduler:$FromScheduler
    Assert-ScopedOwnerUnchanged $before (Read-ScopedOwnerAdmission $Name)
    if ((Read-ScopedOwnerManifest $tag -Image) -cne $candidate) { throw 'Candidate platform manifest changed before replacement' }
    Invoke-OwnerCompose @('up','-d','--no-build','--no-deps','--pull','never','--wait',$Name) | Out-Host
    $after = Read-ScopedOwnerAdmission $Name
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
    if ($Inspect -and $Scheduled) { throw 'Inspection and scheduled writer modes are exclusive' }
    $docker = (Get-Command docker.exe -ErrorAction Stop).Source
    Push-Location -LiteralPath $root
    try {
        if ($Inspect) {
            Invoke-ScopedOwnerUpdate $Service -InspectOnly
        } elseif ($Scheduled) {
            # Tilt schedules one local resource at a time. Its exact live
            # launcher ancestry is checked before each mutating boundary.
            Invoke-ScopedOwnerUpdate $Service -FromScheduler
        } else {
            $mutex = [Threading.Mutex]::new($false, 'Local\BThwaniSurfaceLiveDevelopment')
            $held = $false
            try {
                try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
                if (!$held) { throw 'The live development session owns the current writer admission' }
                Invoke-ScopedOwnerUpdate $Service
            } finally {
                if ($held) { $mutex.ReleaseMutex() }
                $mutex.Dispose()
            }
        }
    } finally { Pop-Location }
}
