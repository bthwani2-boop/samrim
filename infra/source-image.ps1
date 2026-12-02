#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Position=0)][ValidateSet('Status','Check','Build','Update')][string]$Action = 'Status',
    [Parameter(Position=1)][ValidatePattern('^[a-z][a-z0-9-]*$')][string]$Service,
    [ValidatePattern('^sha256:[a-f0-9]{64}$')][string]$ImageId,
    [switch]$NoCache
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot -Parent
$context = 'bthwani-lenovo'
$project = 'bthwani-dev'
function Invoke-Docker { & docker --context $context @args }
function Invoke-Git { & git --no-replace-objects -C $root @args }
function ImageRef([string]$Name,[string]$Tag) { 'bthwani/{0}:{1}' -f $Name,$Tag }
function Get-ImageId([string]$Reference) {
    $ids = @(Invoke-Docker image ls --no-trunc --filter "reference=$Reference" --format '{{.ID}}')
    if ($ids.Count -gt 1) { throw "Ambiguous image reference: $Reference" }
    if ($ids.Count) { return $ids[0] }
}
function Get-Inventory {
    $result = @{}
    $ids = @(Invoke-Docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project")
    if (!$ids.Count) { return $result }
    $rows = Invoke-Docker container inspect --format '{{.Id}}|{{.Image}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.StartedAt}}' @ids
    foreach ($row in $rows) {
        $id,$image,$name,$state,$health,$started = $row.Split('|')
        if (!$name -or $result.ContainsKey($name)) { throw "Ambiguous owner container: $name" }
        $result[$name] = [pscustomobject]@{ Id=$id; Image=$image; State=$state; Health=$health; StartedAt=$started }
    }
    return $result
}
function Get-Source([string]$Name,[string]$Revision) {
    # Canonical owner placement; no parallel service registry.
    $files = @(Invoke-Git ls-tree -r --name-only $Revision -- "services/$Name/backend/Dockerfile" "tests/infra/$Name/Dockerfile")
    if ($files.Count -ne 1) { throw "Expected one committed owner Dockerfile: $Name" }
    $file = $files[0]
    $path = if ($file.StartsWith('services/')) { "services/$Name" } else { "tests/infra/$Name" }
    return [pscustomobject]@{ Context=$path; Dockerfile=$file.Substring($path.Length + 1) }
}
function Assert-ExactImage([string]$Name,[string]$Id) {
    $labels = Invoke-Docker image inspect --format '{{json .Config.Labels}}' $Id | ConvertFrom-Json -AsHashtable
    $revision = $labels['org.opencontainers.image.revision']
    if ($revision -cnotmatch '^[a-f0-9]{40}$' -or $labels['com.bthwani.source-sha'] -cne $revision -or
        (Get-ImageId (ImageRef $Name $revision)) -cne $Id -or (Invoke-Git cat-file -t $revision) -cne 'commit') {
        throw "Unverified image identity: $Name"
    }
    return $revision
}
if (!$IsWindows -or $env:GITHUB_ACTIONS -eq 'true' -or
    (Invoke-Docker context inspect $context --format '{{.Endpoints.docker.Host}}') -cne 'ssh://bthwani-docker') {
    throw 'Run on Surface using the approved Lenovo Docker context.'
}
$head = Invoke-Git rev-parse --verify HEAD
if ($head -cnotmatch '^[a-f0-9]{40}$') { throw 'Missing source commit.' }
$compose = @('compose','--project-name',$project,'-f',(Join-Path $PSScriptRoot 'compose.yaml'))
$model = Invoke-Docker @compose --env-file (Join-Path $PSScriptRoot '.env.example') --profile '*' config --format json | ConvertFrom-Json -AsHashtable
if ($model.name -cne $project) { throw 'Unexpected Compose project.' }
$owned = @($model.services.Keys | Where-Object { $model.services[$_].image -ceq (ImageRef $_ 'dev') })
if ($Service -and $Service -cnotin $owned) { throw "Not a buildable development owner: $Service" }
if ($Action -ne 'Status' -and !$Service) { throw 'Select one service.' }
if ($Action -ne 'Update' -and $ImageId) { throw 'ImageId is only for Update.' }
if ($Action -ne 'Build' -and $NoCache) { throw 'NoCache is only for a deliberate image build.' }

if ($Action -eq 'Status') {
    $inventory = Get-Inventory
    foreach ($name in ($owned | Sort-Object)) {
        if ($Service -and $name -cne $Service) { continue }
        $source = Get-Source $name $head
        $container = $inventory[$name]
        $selected = Get-ImageId (ImageRef $name 'dev')
        $revision = $null
        $relation = 'NOT_RUNNING'
        $changed = @()
        if ($container) {
            try {
                $revision = Assert-ExactImage $name $container.Image
                $changed = @(Invoke-Git diff --name-only $revision $head -- $source.Context)
                $relation = if ($revision -ceq $head) { 'EXACT_REVISION' } elseif (!$changed.Count) { 'SAME_COMMITTED_CONTEXT' } else { 'CONTEXT_CHANGED' }
            } catch { $relation = 'UNVERIFIED'; Write-Warning "$name source identity cannot be established." }
        }
        [pscustomobject]@{
            Service=$name; State=$container.State; Health=$container.Health; Source=$revision
            SourceRelation=$relation; ImageId=$container.Image; SelectedImageId=$selected
            SelectionMatches=($null -ne $container -and $container.Image -ceq $selected)
            ChangedPaths=$changed; LocalChanges=@(Invoke-Git status --porcelain --untracked-files=all -- $source.Context)
        }
    }
    return
}
$source = Get-Source $Service $head
$reference = ImageRef $Service $head
if ($Action -in 'Check','Build') {
    if ($Action -eq 'Build') {
        $existing = Get-ImageId $reference
        if ($existing) {
            if ($NoCache) { throw 'Preserve the existing exact tag; use the separately authorized image refresh procedure.' }
            $null = Assert-ExactImage $Service $existing
            [pscustomobject]@{ Service=$Service; Result='EXISTING_CANDIDATE'; Revision=$head; ImageId=$existing }
            return
        }
    }
    foreach ($entry in (Invoke-Git ls-tree -r $head -- $source.Context)) {
        if ($entry -notmatch '^100(644|755) blob ') { throw 'Non-regular committed build input.' }
    }
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('bthwani-image-' + [guid]::NewGuid())
    New-Item -ItemType Directory $scratch | Out-Null
    try {
        $archive = Join-Path $scratch 'source.tar'
        Invoke-Git archive --format=tar "--output=$archive" $head -- $source.Context
        & tar -xf $archive -C $scratch
        $buildContext = Join-Path $scratch $source.Context
        $dockerfile = Join-Path $buildContext $source.Dockerfile
        $build = @('--file',$dockerfile,'--build-arg',"BTHWANI_BUILD_SHA=$head",'--tag',$reference)
        Invoke-Docker build --check @build $buildContext
        if ($Action -eq 'Check') { return }
        if ($NoCache) { $build += '--no-cache' }
        Invoke-Docker build @build $buildContext
        $id = Get-ImageId $reference
        if (!$id -or (Assert-ExactImage $Service $id) -cne $head) { throw 'Candidate image readback failed.' }
        [pscustomobject]@{ Service=$Service; Result='CANDIDATE_BUILT'; Revision=$head; ImageId=$id }
    } finally {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
    return
}
# Explicit owner reconciliation, after actual restart authority and owner/image admission.
if (!$ImageId) { throw 'Supply the exact tested and admitted ImageId; no implicit build or selection.' }
$targetRevision = Assert-ExactImage $Service $ImageId
if (@(Invoke-Git diff --name-only $targetRevision $head -- $source.Context).Count) {
    throw 'Candidate source context differs from current committed owner source.'
}
$before = Get-Inventory
$current = $before[$Service]
if (!$current) { throw 'Fresh provisioning is a separate owner lifecycle.' }
$previousRevision = Assert-ExactImage $Service $current.Image
$selectedReference = ImageRef $Service 'dev'
if ((Get-ImageId $selectedReference) -cne $current.Image) {
    throw 'Selected and serving images differ; reconcile the actual outcome before retry.'
}
if (@(Invoke-Git diff --name-only $previousRevision $targetRevision -- "$($source.Context)/database").Count) {
    throw 'Database inputs changed; use the separately authorized SQL-01 owner transition.'
}
$runtimeEnv = Join-Path $PSScriptRoot '.env'
if (!(Test-Path -LiteralPath $runtimeEnv -PathType Leaf) -or !(Get-Acl -LiteralPath $runtimeEnv).AreAccessRulesProtected) {
    throw 'Missing or unrestricted private runtime configuration.'
}
$runtime = $compose + @('--env-file',$runtimeEnv)
$resolved = Invoke-Docker @runtime --profile '*' config --format json | ConvertFrom-Json -AsHashtable
if ($resolved.name -cne $project -or $resolved.services[$Service].image -cne $selectedReference -or $resolved.services[$Service].build) {
    throw 'Unexpected serving configuration.'
}
foreach ($volume in $resolved.volumes.GetEnumerator()) {
    if (!$volume.Value.external -or $volume.Value.name -cne ('{0}_{1}' -f $project,$volume.Key)) { throw 'Unexpected storage boundary.' }
}
foreach ($dependency in $resolved.services[$Service].depends_on.Keys) {
    $peer = $before[$dependency]
    if (!$peer -or $peer.State -cne 'running' -or $peer.Health -cne 'healthy') { throw "Dependency not ready: $dependency" }
}
if ($ImageId -ceq $current.Image) {
    [pscustomobject]@{ Service=$Service; Result='ALREADY_SERVING'; Revision=$targetRevision; ImageId=$ImageId; Health=$current.Health }
    return
}
# Previous immutable tag stays available. Never blindly retry an unknown outcome.
if ($ImageId -cne $current.Image) { Invoke-Docker image tag $ImageId $selectedReference }
Invoke-Docker @runtime up -d --no-build --no-deps --pull never --wait --wait-timeout 120 $Service
$after = Get-Inventory
if ($after[$Service].Image -cne $ImageId -or (Get-ImageId $selectedReference) -cne $ImageId) { throw 'Serving image readback failed.' }
foreach ($name in $before.Keys) {
    if ($name -cne $Service -and ($before[$name].Id -cne $after[$name].Id -or $before[$name].StartedAt -cne $after[$name].StartedAt)) {
        throw "Unrelated container changed during reconciliation: $name"
    }
}
[pscustomobject]@{ Service=$Service; Result='CONTAINER_RECONCILED'; Revision=$targetRevision; ImageId=$ImageId;
    PreviousImageId=$current.Image; Health=$after[$Service].Health; OwnerBehavior='VERIFY_AT_OWNER' }
