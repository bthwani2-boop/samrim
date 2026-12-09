#requires -Version 7.0
# Fresh, distinct owner databases and native DSH backup/restore.
# Never provisions or connects to a retained database or service.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('default','bthwani-lenovo')][string]$DockerContext)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$admin = 'bthwani_agent01_admin' # existing development role fixture contract
$sourceDb = 'bthwani_agent01_synthetic'
$dshDb = 'bthwani_dsh_dev'
$dshSchema = 'dsh_test_agent01'
$identityDb = 'bthwani_identity_dev'
$identitySchema = 'identity_test_fresh'
$wltDb = 'bthwani_wlt_dev'
$nonce = [guid]::NewGuid().ToString('N')
$name = "bthwani-fresh-pg-$nonce"
$label = "com.bthwani.fresh-proof=$nonce"
$container = $null
$creationAttempted = $false
# Bound the fixture to the hosted proof's 30-minute execution envelope.
# Docker removes it on exit even if the initiating process is killed.
$fixtureCommand = @('timeout','-s','TERM','-k','10','1800','docker-entrypoint.sh','postgres')
# One ephemeral credential for the existing disposable development role fixture's
# principals. No retained credential or application connection is used.
$fixturePassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
$binary = Join-Path ([IO.Path]::GetTempPath()) "bthwani-db-proof-$nonce"
$cartBinary = "$binary-cart"
$identityBinary = "$binary-identity"
$dshServingBinary = "$binary-dsh-serving"
$dispatchBinary = "$binary-dispatch"
$fulfillmentBinary = "$binary-fulfillment"
$storeCaptainBinary = "$binary-storecaptain"
$fulfillmentHTTPBinary = "$binary-fulfillment-http"
$wltBinary = "$binary-wlt"
$nativePassed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)

function Invoke-Docker([string[]]$Arguments) {
    $result = & docker --context $DockerContext @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Native Docker failed: $($Arguments[0])" }
    return ($result -join [Environment]::NewLine).Trim()
}
function Find-DisposableFixture {
    $id = Invoke-Docker @('ps','-aq','--no-trunc','--filter',"label=$label")
    if (!$id) { return }
    if ($id -cnotmatch '^[a-f0-9]{64}$' -or ($container -and $id -cne $container)) {
        throw 'Disposable identity is ambiguous'
    }
    return $id
}
function Read-DisposableFixture([string]$Id) {
    $details = (Invoke-Docker @('inspect',$Id)) | ConvertFrom-Json
    if ($details.Id -cne $Id -or $details.Name -cne "/$name" -or
        $details.Config.Labels.'com.bthwani.fresh-proof' -cne $nonce -or
        !$details.HostConfig.AutoRemove -or $details.Path -cne '/bin/busybox' -or
        ($details.Args -join [char]0) -cne ($fixtureCommand -join [char]0) -or
        $details.HostConfig.NetworkMode -ne 'none' -or
        @($details.HostConfig.PortBindings.PSObject.Properties).Count -gt 0 -or
        $details.HostConfig.Binds -or !$details.HostConfig.Tmpfs.'/var/lib/postgresql' -or
        @($details.Mounts | Where-Object Type -ne 'tmpfs').Count -ne 0) {
        throw 'Disposable ownership, isolation or bounded lifetime not proven'
    }
    return $details
}
function Remove-DisposableFixture {
    # Recover a lost run response by the unique nonce, not by a name prefix.
    $id = Find-DisposableFixture
    if (!$id) {
        if ($container -and (Invoke-Docker @('ps','-aq','--no-trunc','--filter',"id=$container"))) {
            throw 'Disposable label missing from the original container'
        }
        return
    }
    try {
        $null = Read-DisposableFixture $id
    } catch {
        # Auto-removal may win the race with inspection. Only accept
        # independently verified absence; never remove an unverified resource.
        if ((Find-DisposableFixture) -or (Invoke-Docker @('ps','-aq','--no-trunc','--filter',"id=$id"))) { throw }
        return
    }
    $null = & docker --context $DockerContext rm -f $id
    $removeExit = $LASTEXITCODE
    if ((Find-DisposableFixture) -or (Invoke-Docker @('ps','-aq','--no-trunc','--filter',"id=$id"))) {
        throw "Disposable cleanup incomplete: $id"
    }
    if ($removeExit -ne 0) { Write-Warning 'Removal returned an error; exact disposable absence independently verified' }
}
function Add-NativePassEvidence([string]$Package,[string]$Test,[string]$Output) {
    if (!$Package -or $Package -match '\s') { throw 'Missing native Go package identity' }
    $lines = $Output -split '\r?\n'
    if ($lines -cnotcontains 'PASS' -or ($lines -cmatch '^\s*--- (FAIL|SKIP):')) {
        throw "Native owner test did not pass: $Test"
    }
    $rootPass = $false
    foreach ($line in $lines) {
        if ($line -cmatch '^\s*--- PASS: (\S+) \([0-9]+(?:\.[0-9]+)?s\)$') {
            $name = $Matches[1]
            if ($name -ceq $Test) { $rootPass = $true }
            elseif (!$name.StartsWith($Test+'/',[StringComparison]::Ordinal)) { throw 'Unexpected owner test' }
            $null = $nativePassed.Add("$Package"+[char]9+$name)
        }
    }
    if (!$rootPass) { throw "Missing native owner test: $Test" }
}
function Invoke-DshPostgresTest([string]$Binary,[string]$Package,[string]$DatabaseEnv,[string]$Test) {
    if ($DatabaseEnv -cnotin @('BTHWANI_DISPATCH_TEST_DATABASE_URL','BTHWANI_FULFILLMENT_TEST_DATABASE_URL','BTHWANI_STORECAPTAIN_TEST_DATABASE_URL') -or
        $Test -cnotmatch '^Test(CaptainDispatchRealPostgres|FulfillmentCustodyAndCompletionRealPostgres|StoreCaptainMembershipRealPostgres|FulfillmentRoutesJoinedPostgresHTTP)$') {
        throw 'Unadmitted DSH PostgreSQL owner test'
    }
    if (!(Test-Path -LiteralPath $Binary -PathType Leaf)) { throw "Missing DSH test binary: $Test" }
    $name = [IO.Path]::GetFileName($Binary)
    $null = Invoke-Docker @('cp',$Binary,($container + ':/tmp/' + $name))
    $null = Invoke-Docker @('exec',$container,'chmod','755',('/tmp/' + $name))
    $listed = Invoke-Docker @('exec',$container,('/tmp/' + $name),'-test.list',('^' + $Test + '$'))
    if ($listed -cne $Test) { throw "Native DSH test missing: $Test" }
    $command = 'export BTHWANI_DSH_BASELINE_DIR=/agent02/services/dsh/database/schema; export ' + $DatabaseEnv + '="host=127.0.0.1 dbname=' + $dshDb + ' user=bthwani_dsh_owner password=$PGPASSWORD sslmode=disable"; exec /tmp/' +
        $name + ' -test.v -test.run "^' + $Test + '$" -test.count=1 -test.timeout=120s'
    $arguments = @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true',$container,'sh','-ec',$command)
    $proofLines = & docker --context $DockerContext @arguments 2>&1
    $proof = ($proofLines | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine
    if ($LASTEXITCODE -ne 0) {
        throw "Native DSH PostgreSQL test failed: $Test`n$($proof -join [Environment]::NewLine)"
    }
    $proof | Write-Output
    Add-NativePassEvidence $Package $Test $proof
}
function Assert-WltRuntimeAdmission([string]$Expected) {
    $proof = Invoke-Docker @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true',"-e","WLT_FRESH_RUNTIME_PROOF=$Expected",
        $container,'sh','-ec','export BTHWANI_CI_DISPOSABLE_PASSWORD="$PGPASSWORD"; exec /tmp/wlt-runtime-proof -test.v -test.run "^TestFreshWalletRuntimeAdmission$"')
    Add-NativePassEvidence $wltPackage 'TestFreshWalletRuntimeAdmission' $proof
}
function Assert-OwnerRuntimeAdmission([string]$Owner,[string]$Expected,[bool]$DshCart=$true,[bool]$DshSchedule=$false,[bool]$DshEmployees=$false,[bool]$DshPush=$false) {
    if ($Owner -eq 'wlt') {
        Assert-WltRuntimeAdmission $Expected
        return
    }
    $argsForOwner = switch ($Owner) {
        'identity' {
            @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true','-e',"IDENTITY_DB_SCHEMA=$identitySchema",$container,
                'sh','-ec','export IDENTITY_TEST_DATABASE_URL="host=127.0.0.1 dbname=bthwani_identity_dev user=bthwani_identity_runtime password=$PGPASSWORD sslmode=disable"; exec /tmp/identity-db-proof verify-development-db')
        }
        'dsh' {
            @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true','-e',"DSH_ENABLE_ISOLATED_CUSTOMER_CART=$($DshCart.ToString().ToLowerInvariant())",'-e',"DSH_ENABLE_ISOLATED_STORE_AVAILABILITY=$($DshSchedule.ToString().ToLowerInvariant())",'-e',"DSH_ENABLE_ISOLATED_EMPLOYEES=$($DshEmployees.ToString().ToLowerInvariant())",'-e',"DSH_ENABLE_ISOLATED_CAPTAIN_STANDING=$($DshPush.ToString().ToLowerInvariant())",'-e','REF_POSTGRES_DB=bthwani_dsh_dev','-e','REF_POSTGRES_USER=bthwani_dsh_runtime','-e',"DSH_DB_SCHEMA=$dshSchema",'-e','DSH_DB_HOST=127.0.0.1',$container,
                'sh','-ec','export REF_POSTGRES_PASSWORD=$PGPASSWORD; exec /tmp/dsh-serving-proof -mode verify-development-db')
        }
        default { throw "Unknown owner: $Owner" }
    }
    $result = & docker --context $DockerContext @argsForOwner 2>&1
    $exitCode = $LASTEXITCODE
    $output = ($result -join [Environment]::NewLine).Trim()
    if ($Expected -eq 'admit') {
        $expectedOutput = $Owner.ToUpperInvariant()+'_DEVELOPMENT_DATABASE_PASS'
        if ($Owner -eq 'dsh' -and $DshCart) { $expectedOutput += [Environment]::NewLine + 'DSH_CUSTOMER_CART_DATABASE_PASS' }
        if ($exitCode -ne 0 -or $output -cne $expectedOutput) {
            $reason = switch -Regex ($output) {
                '^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} DSH Customer Cart cannot start: (Customer Cart requires its owner schema, PostGIS and serving privileges(?:: [a-z_]+:(?:missing|SELECT|INSERT|UPDATE|DELETE|USAGE|EXECUTE)(?:, [a-z_]+:(?:missing|SELECT|INSERT|UPDATE|DELETE|USAGE|EXECUTE))*| \(SQLSTATE [A-Z0-9]{5}\))?)$' { $Matches[1] }
                '^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} (DSH public discovery readiness: DSH development runtime requires its dedicated database and limited role|DSH public discovery readiness \(SQLSTATE [A-Z0-9]{5}\))$' { $Matches[1] }
                default { 'unexpected verifier response' }
            }
            throw "Owner runtime did not admit ($Owner, exit $exitCode): $reason"
        }
    } elseif ($Expected -eq 'deny') {
        if ($exitCode -ne 1 -or $output -notmatch 'development runtime requires its dedicated database and limited role') {
            throw "Owner runtime did not reject invalid privileges: $Owner"
        }
    } elseif ($Expected -eq 'deny-push') {
        if ($Owner -ne 'dsh' -or $exitCode -ne 1 -or $output -cnotmatch '^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} DSH push device storage cannot start: OWNER_UNAVAILABLE$') {
            throw "DSH did not reject missing or underprivileged push device storage: exit=$exitCode"
        }
    } elseif ($Expected -eq 'deny-discovery') {
        if ($Owner -ne 'dsh' -or $exitCode -ne 1 -or $output -cnotmatch '^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} DSH public discovery readiness \(SQLSTATE 42P01\)$') {
            throw "DSH did not reject missing configured public projection: exit=$exitCode"
        }
    } elseif ($Expected -eq 'deny-employees') {
        if ($Owner -ne 'dsh' -or $exitCode -ne 1 -or $output -cnotmatch '^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} DSH employee directory cannot start: isolated employee directory migration unavailable$') {
            throw 'DSH preflight did not reject the incomplete employee storage grants'
        }
    } else { throw "Unknown admission expectation: $Expected" }
}
function Invoke-Pg([string]$Database,[string]$Role,[string]$Sql) {
    $result = $Sql | & docker --context $DockerContext exec -i $container psql -h 127.0.0.1 -X -qAt -v ON_ERROR_STOP=1 -U $Role -d $Database --single-transaction -f -
    if ($LASTEXITCODE -ne 0) { throw "Native PostgreSQL failed: $Database / $Role" }
    return ($result -join [Environment]::NewLine).Trim()
}
function Assert-Pg([string]$Database,[string]$Role,[string]$Sql,[string]$Expected) {
    if ((Invoke-Pg $Database $Role $Sql) -cne $Expected) { throw "Unexpected readback: $Database / $Role" }
}
function Assert-Denied([string]$Database,[string]$Role,[string]$Sql) {
    Assert-PgError $Database $Role $Sql '42501'
}
function Assert-PgError([string]$Database,[string]$Role,[string]$Sql,[string]$State) {
    $result = & docker --context $DockerContext exec $container psql -h 127.0.0.1 -X -qAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U $Role -d $Database -c $Sql 2>&1
    if ($LASTEXITCODE -eq 0 -or ($result | Out-String) -notmatch "\b$State\b") {
        throw "Expected PostgreSQL error $State in $Database for $Role using $Sql. Output: $($result | Out-String)"
    }
}
function Assert-FreshAccessRejectsCrossOwnerGrant([string]$Owner,[string]$Acl) {
    $database = "bthwani_${Owner}_dev"
    $runtime = "bthwani_${Owner}_runtime"
    $principal = "bthwani_${Owner}_owner"
    foreach ($peer in @('identity','dsh','wlt')) {
        if ($peer -eq $Owner) { continue }
        $peerDatabase = "bthwani_${peer}_dev"
        $peerRuntime = "bthwani_${peer}_runtime"
        foreach ($fault in @(
            @{Database=$peerDatabase; Role=$runtime},
            @{Database=$database; Role=$peerRuntime}
        )) {
            $null = Invoke-Pg 'postgres' $admin "GRANT CONNECT ON DATABASE $($fault.Database) TO $($fault.Role);"
            try {
                $sql = "SET ROLE $principal;" + [Environment]::NewLine + $Acl
                $result = $sql | & docker --context $DockerContext exec -i $container psql -X -qAt -h 127.0.0.1 -U $admin -d $database -v ON_ERROR_STOP=1 -v VERBOSITY=verbose --single-transaction -f - 2>&1
                $exitCode = $LASTEXITCODE
                if ($exitCode -eq 0 -or ($result | Out-String) -notmatch '\bP0001\b' -or
                    ($result | Out-String) -notmatch 'runtime access requires a fresh dedicated owner and restricted principal') {
                    throw "Fresh owner ACL did not reject cross-owner connection: $Owner"
                }
            } finally {
                $null = Invoke-Pg 'postgres' $admin "REVOKE CONNECT ON DATABASE $($fault.Database) FROM $($fault.Role);"
            }
            Assert-ConnectDenied $fault.Database $fault.Role
        }
    }
}
function Assert-ConnectDenied([string]$Database,[string]$Role) {
    $result = & docker --context $DockerContext exec $container psql -X -qAt -h 127.0.0.1 -U $Role -d $Database -c 'SELECT 1' 2>&1
    if ($LASTEXITCODE -eq 0 -or ($result | Out-String) -notmatch 'permission denied for database') {
        throw "Expected cross-owner connection denial: $Database / $Role"
    }
}
function Assert-ScramAuthentication([string]$Database,[string]$Role) {
    foreach ($transport in @('tcp','socket')) {
        $endpoint = @()
        if ($transport -eq 'tcp') { $endpoint = @('-h','127.0.0.1') }
        $query = @('psql','-X','-w','-qAt') + $endpoint + @('-U',$Role,'-d',$Database,'-v','ON_ERROR_STOP=1','-c','SELECT 1')
        if ((Invoke-Docker (@('exec',$container) + $query)) -cne '1') {
            throw "Expected authenticated fixture connection: $Database / $Role / $transport"
        }
        $arguments = @('exec','-e','LC_ALL=C','-e','PGPASSWORD=incorrect-disposable-proof',$container) + $query
        $result = & docker --context $DockerContext @arguments 2>&1
        if ($LASTEXITCODE -eq 0 -or ($result | Out-String) -notmatch 'password authentication failed') {
            throw "Expected SCRAM authentication denial: $Database / $Role / $transport"
        }
    }
}
function New-Database([string]$Database,[string]$Owner,[string[]]$ConnectRoles) {
    $null = Invoke-Docker @('exec',$container,'createdb','-h','127.0.0.1','-U',$admin,'-O',$Owner,'--template=template0',$Database)
    $null = Invoke-Pg 'postgres' $admin "REVOKE ALL ON DATABASE $Database FROM PUBLIC; GRANT CONNECT ON DATABASE $Database TO $($ConnectRoles -join ',');"
    $null = Invoke-Pg $Database $admin 'REVOKE ALL ON SCHEMA public FROM PUBLIC;'
}
function Read-Baseline([string]$Owner,[string]$Directory,[string]$Schema) {
    $relative = "services/$Owner/database/$Directory"
    $folder = Join-Path $root $relative
    $files = @(Get-ChildItem -LiteralPath $folder -Force | Sort-Object -Property Name -CaseSensitive)
    $tracked = @(git -C $root ls-files -- "$relative/*")
    if ($LASTEXITCODE -ne 0 -or !$files.Count -or $files.Count -ne $tracked.Count) { throw "Incomplete baseline: $relative" }
    $parts = foreach ($file in $files) {
        $path = "$relative/$($file.Name)"
        if ($file.PSIsContainer -or $file.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
            $file.Name -cnotmatch '^[0-9]{2}_[a-z0-9_]+\.sql$' -or $tracked -cnotcontains $path) {
            throw "Unadmitted baseline entry: $path"
        }
        $blob = git -C $root hash-object -- $path
        if ($LASTEXITCODE -ne 0 -or $blob -cne (git -C $root rev-parse ($revision + ':' + $path))) {
            throw "Baseline source differs from candidate: $path"
        }
        [IO.File]::ReadAllText($file.FullName,[Text.UTF8Encoding]::new($false,$true)).Replace('__SCHEMA__',$Schema)
    }
    return ($parts -join [Environment]::NewLine)
}
function Install-Baseline([string]$Database,[string]$Owner,[string]$Role,[string]$Schema,[bool]$Sandbox=$false) {
    $sql = Read-Baseline $Owner 'schema' $Schema
    if ($Sandbox) { $sql += [Environment]::NewLine + (Read-Baseline $Owner 'sandbox' $Schema) }
    $null = Invoke-Pg $Database $admin ("SET ROLE $Role;" + [Environment]::NewLine + $sql)
}
function Read-DshSnapshot([string]$Database) {
    # PostgreSQL's precedence-aware deparser canonicalizes CHECK expressions;
    # compare actual catalog semantics, ownership and ACLs, plus native data dump.
    $sql = @"
WITH ns AS (SELECT * FROM pg_namespace WHERE nspname='$dshSchema'),
rels AS (SELECT c.* FROM pg_class c JOIN ns ON c.relnamespace=ns.oid)
SELECT jsonb_build_object(
 'namespace',(SELECT jsonb_build_array(nspname,pg_get_userbyid(nspowner),nspacl::text) FROM ns),
 'relations',(SELECT jsonb_agg(jsonb_build_array(relname,relkind,pg_get_userbyid(relowner),relacl::text,relrowsecurity,relforcerowsecurity,reloptions,relreplident,CASE WHEN relkind IN ('v','m') THEN pg_get_viewdef(oid,true) END) ORDER BY relname) FROM rels),
 'columns',(SELECT jsonb_agg(jsonb_build_array(c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,a.attacl::text,pg_get_expr(d.adbin,d.adrelid,true),a.attcollation::regcollation::text) ORDER BY c.relname,a.attnum)
 FROM rels c JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped),
 'constraints',(SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,k.contype,pg_get_constraintdef(k.oid,true),k.convalidated,k.condeferrable,k.condeferred,k.conenforced) ORDER BY c.relname,k.conname)
 FROM rels c JOIN pg_constraint k ON k.conrelid=c.oid),
 'indexes',(SELECT jsonb_agg(jsonb_build_array(c.relname,pg_get_indexdef(i.indexrelid,0,true),i.indisunique,i.indisvalid,i.indisready,i.indisprimary) ORDER BY c.relname) FROM pg_index i JOIN rels c ON c.oid=i.indexrelid),
 'triggers',(SELECT jsonb_agg(jsonb_build_array(c.relname,t.tgname,pg_get_triggerdef(t.oid,true),t.tgenabled) ORDER BY c.relname,t.tgname) FROM rels c JOIN pg_trigger t ON t.tgrelid=c.oid WHERE NOT t.tgisinternal),
 'routines',(SELECT jsonb_agg(jsonb_build_array(p.proname,pg_get_function_identity_arguments(p.oid),pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner),p.proacl::text) ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)) FROM pg_proc p JOIN ns ON p.pronamespace=ns.oid WHERE p.prokind IN ('f','p','w')),
 'policies',(SELECT jsonb_agg(to_jsonb(p) ORDER BY tablename,policyname) FROM pg_policies p WHERE schemaname='$dshSchema'),
 'sequences',(SELECT jsonb_agg(jsonb_build_array(c.relname,s.seqtypid::regtype::text,s.seqstart,s.seqincrement,s.seqmax,s.seqmin,s.seqcache,s.seqcycle) ORDER BY c.relname) FROM pg_sequence s JOIN rels c ON c.oid=s.seqrelid)
)::text;
"@
    $catalog = Invoke-Pg $Database $admin $sql
    # Native data-only dumps can order cyclic foreign-key relations differently
    # after a full restore. Compare the complete native SQL payload in stable
    # archive-entry order, retaining table association, row order and all values.
    $snapshotArchive = '/tmp/dsh-snapshot.dump'
    $snapshotList = '/tmp/dsh-snapshot.list'
    $null = Invoke-Docker @('exec',$container,'pg_dump','-h','127.0.0.1','--data-only','--format=custom',
        "--schema=$dshSchema",'-U',$admin,'-d',$Database,'-f',$snapshotArchive)
    $toc = Invoke-Docker @('exec',$container,'pg_restore','--list',$snapshotArchive)
    $entries = [Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
    $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($line in ($toc -split '\r?\n')) {
        if ($line -match '^\s*(?:;.*)?$') { continue }
        if ($line -cnotmatch '^([0-9]+); [0-9]+ [0-9]+ (.+)$') { throw 'Unrecognized native archive entry' }
        $id = $Matches[1]
        $key = $Matches[2]
        if (!$ids.Add($id) -or $entries.ContainsKey($key)) { throw 'Ambiguous native archive entry' }
        $entries.Add($key,$line)
    }
    if (!$entries.Count) { throw 'Missing native data archive entries' }
    ($entries.Values -join "`n") | & docker --context $DockerContext exec -i $container sh -ec 'cat > /tmp/dsh-snapshot.list'
    if ($LASTEXITCODE -ne 0) { throw 'Native archive order unavailable' }
    $data = Invoke-Docker @('exec',$container,'pg_restore',"--use-list=$snapshotList",'--file=-','--restrict-key=bthwaniFreshProof','--exit-on-error',$snapshotArchive)
    if (!$catalog -or !$data) { throw 'Incomplete DSH catalog or data proof' }
    return "$catalog$([Environment]::NewLine)$data"
}
function Assert-OwnerAccess([string]$Database,[string]$Role,[string]$Schema,[string]$Query,[string]$Expected) {
    Assert-Pg $Database $Role $Query $Expected
    Assert-Denied $Database $Role "CREATE TABLE $Schema.unauthorized_ddl(id integer)"
    Assert-Denied $Database $Role 'CREATE TEMP TABLE unauthorized_temp(id integer)'
}
function Assert-DshReadback([string]$Database) {
    Assert-Pg $Database $admin "SELECT revision FROM $dshSchema.public_revision WHERE singleton;" '7'
    Assert-Pg $Database $admin "SELECT count(*) FROM $dshSchema.service_cities WHERE id='preserved-city' AND active AND timezone_name='Asia/Aden';" '1'
    Assert-OwnerAccess $Database 'bthwani_dsh_reader' $dshSchema "SELECT revision FROM $dshSchema.public_revision;" '7'
    Assert-Denied $Database 'bthwani_dsh_reader' "UPDATE $dshSchema.public_revision SET revision=8;"
    Assert-Pg $Database $admin "SELECT revision FROM $dshSchema.public_revision;" '7'
    Assert-DshCategoryHierarchy $Database $admin
    Assert-DshSharedCatalog $Database $admin
    Assert-Pg $Database $admin "SELECT count(*) FROM $dshSchema.employees e JOIN $dshSchema.employee_registration_audit a ON (e.employer_kind,e.employer_id,e.id)=(a.employer_kind,a.employer_id,a.employee_id) WHERE e.id='00000000-0000-4000-8000-000000000001' AND e.display_name='Restore Employee' AND e.end_date IS NULL AND a.operation_id='00000000-0000-4000-8000-000000000002' AND a.request_hash=decode(repeat('ab',32),'hex');" '1'
}
function Assert-DshCategoryHierarchy([string]$Database,[string]$Role) {
    Assert-Pg $Database $Role @"
SELECT string_agg(concat_ws(':', id, coalesce(parent_id,'root'), name, active, version), ',' ORDER BY id)
FROM $dshSchema.catalog_categories WHERE vertical_id='restore-vertical';
"@ 'restore-child:restore-parent:Child:t:2,restore-leaf:restore-child:Leaf:f:1,restore-parent:root:Parent:t:1'
}
function Assert-DshSharedCatalog([string]$Database,[string]$Role) {
    Assert-Pg $Database $Role @"
SELECT string_agg(concat_ws(':', store_id, product_id, product_scope, variant_id, price_yer, stock_units), ',' ORDER BY store_id,product_id,id)
FROM $dshSchema.customer_offer_states WHERE store_id IN ('restore-store-a','restore-store-b');
"@ 'restore-store-a:restore-local:STORE_SCOPED:restore-local-variant:50:2,restore-store-a:restore-shared:SHARED:restore-variant:275:9,restore-store-b:restore-shared:SHARED:restore-variant:300:0'
}

Push-Location $root
try {
    if ($DockerContext -eq 'default') {
        if (!$IsLinux -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
            $env:GITHUB_RUN_ID -notmatch '^[0-9]+$' -or $env:DOCKER_HOST -or
            (Invoke-Docker @('context','show')) -ne 'default') { throw 'Default context requires GitHub-hosted Linux' }
    } elseif (!$IsWindows -or (Invoke-Docker @('context','inspect',$DockerContext,'--format','{{.Endpoints.docker.Host}}')) -notmatch '^ssh://') {
        throw 'Local proof requires the approved Surface-to-Lenovo SSH context'
    }
    $revision = git rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0 -or $revision -cnotmatch '^[a-f0-9]{40}$') { throw 'Missing candidate identity' }
    if ($DockerContext -eq 'default' -and $revision -cne $env:CI_SOURCE_SHA) { throw 'Fresh proof candidate mismatch' }
    $inputs = @('services/identity/database/schema','services/identity/database/access','services/identity/backend',
        'services/dsh/database/schema','services/dsh/database/access','services/wlt/database/schema','services/wlt/database/sandbox',
        'services/dsh/backend','services/wlt/backend','tests/infra/verify-owner-postgres-ci.sh','tests/infra/verify-isolated-postgres.ps1',
        '.go-version','tools/dev/check-go.mjs')
    if ($DockerContext -ne 'default') { $inputs += @('infra/compose.yaml','infra/.env.example') }
    if (git status --porcelain -- $inputs) { throw 'Fresh proof inputs are not committed' }
    $image = $env:BTHWANI_CI_POSTGRES_IMAGE
    if ($DockerContext -ne 'default') {
        $model = (Invoke-Docker @('compose','--project-name','bthwani-live','--env-file','infra/.env.example',
            '-f','infra/compose.yaml','--profile','*','config','--format','json')) | ConvertFrom-Json
        $image = $model.services.postgres.image
    }
    if ($image -cnotmatch '^postgis/postgis:18-3[.]7-alpine@sha256:[a-f0-9]{64}$') { throw 'Canonical PostgreSQL / PostGIS image is not pinned' }
    if (Invoke-Docker @('ps','-aq','--filter',"label=$label")) { throw 'Fixture label already exists' }

    # Compile the native development-role test using the pinned Go resolver.
    $goExecutable = & node --input-type=module -e 'import {readFileSync} from "node:fs"; import {resolvePinnedGo} from "./tools/dev/check-go.mjs"; process.stdout.write(resolvePinnedGo(readFileSync(".go-version","utf8").trim()));'
    if ($LASTEXITCODE -ne 0 -or @($goExecutable).Count -ne 1 -or !$goExecutable) { throw 'Pinned Go unavailable' }
    $previous = @{}
    foreach ($key in @('GOOS','GOARCH','CGO_ENABLED','GOTOOLCHAIN','GOWORK','GOFLAGS')) { $previous[$key]=[Environment]::GetEnvironmentVariable($key,'Process') }
    try {
        $env:GOOS='linux'; $env:GOARCH='amd64'; $env:CGO_ENABLED='0'; $env:GOTOOLCHAIN='local'; $env:GOWORK='off'; $env:GOFLAGS=''
        Push-Location services/identity/backend
        try {
            & $goExecutable build -mod=readonly -o $identityBinary ./cmd/identity
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $identityBinary -PathType Leaf)) { throw 'Identity proof compilation failed' }
        } finally { Pop-Location }
        Push-Location services/dsh/backend
        try {
            & $goExecutable build -mod=readonly -o $dshServingBinary ./cmd/dsh
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $dshServingBinary -PathType Leaf)) { throw 'DSH serving proof compilation failed' }
            $dshPackage = & $goExecutable list -mod=readonly -f '{{.ImportPath}}' ./internal/ownerschema
            if ($LASTEXITCODE -ne 0 -or @($dshPackage).Count -ne 1 -or !$dshPackage -or $dshPackage -match '\s') { throw 'Missing DSH package identity' }
            & $goExecutable test -mod=readonly -c -o $binary ./internal/ownerschema
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'DSH proof compilation failed' }
            # Hosted CI executes the same Cart test once in its measured owner
            # integration stage. Local development retains this native proof.
            if ($DockerContext -eq 'bthwani-lenovo') {
                & $goExecutable test -mod=readonly -c -o $cartBinary ./internal/customercart
                if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $cartBinary -PathType Leaf)) { throw 'Customer Cart proof compilation failed' }
                foreach ($entry in @(
                    @{Package='./internal/dispatch'; PackageVariable='dispatchPackage'; Binary=$dispatchBinary},
                    @{Package='./internal/fulfillment'; PackageVariable='fulfillmentPackage'; Binary=$fulfillmentBinary},
                    @{Package='./internal/storecaptain'; PackageVariable='storeCaptainPackage'; Binary=$storeCaptainBinary}
                )) {
                    $packageName = & $goExecutable list -mod=readonly -f '{{.ImportPath}}' $entry.Package
                    if ($LASTEXITCODE -ne 0 -or @($packageName).Count -ne 1 -or !$packageName -or $packageName -match '\s') { throw "Missing DSH test package identity: $($entry.Package)" }
                    Set-Variable -Name $entry.PackageVariable -Value $packageName
                    & $goExecutable test -mod=readonly -c -o $entry.Binary $entry.Package
                    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $entry.Binary -PathType Leaf)) { throw "DSH PostgreSQL test compilation failed: $($entry.Package)" }
                }
                $httpPackage = & $goExecutable list -mod=readonly -f '{{.ImportPath}}' ./cmd/dsh
                if ($LASTEXITCODE -ne 0 -or @($httpPackage).Count -ne 1 -or !$httpPackage -or $httpPackage -match '\s') { throw 'Missing DSH HTTP test package identity' }
                & $goExecutable test -mod=readonly -c -o $fulfillmentHTTPBinary ./cmd/dsh
                if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $fulfillmentHTTPBinary -PathType Leaf)) { throw 'DSH joined HTTP proof compilation failed' }
            }
        } finally { Pop-Location }
        Push-Location services/wlt/backend
        try {
            $wltPackage = & $goExecutable list -mod=readonly -f '{{.ImportPath}}' ./cmd/wlt
            if ($LASTEXITCODE -ne 0 -or @($wltPackage).Count -ne 1 -or !$wltPackage -or $wltPackage -match '\s') { throw 'Missing WLT package identity' }
            & $goExecutable test -mod=readonly -c -o $wltBinary ./cmd/wlt
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $wltBinary -PathType Leaf)) { throw 'WLT proof compilation failed' }
        } finally { Pop-Location }
    } finally { foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') } }

    $pullPolicy = if ($DockerContext -eq 'default') { 'missing' } else { 'never' }
    # Pass the disposable password through this child process's environment,
    # not command arguments or an authored file. All owner probes use TCP.
    $previousPostgresPassword = $env:POSTGRES_PASSWORD
    $previousPgPassword = $env:PGPASSWORD
    try {
        $env:POSTGRES_PASSWORD = $fixturePassword
        $env:PGPASSWORD = $fixturePassword
        $creationAttempted = $true
        $container = Invoke-Docker (@('run','--detach','--rm','--name',$name,'--network','none',
            '--tmpfs','/var/lib/postgresql:rw,size=536870912','--label',$label,'--pull',$pullPolicy,
            '--env','POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256','--env','POSTGRES_HOST_AUTH_METHOD=scram-sha-256',
            '--env','POSTGRES_PASSWORD','--env','PGPASSWORD','--env',"POSTGRES_USER=$admin",'--env','POSTGRES_DB=postgres',
            '--entrypoint','/bin/busybox',$image) + $fixtureCommand)
    } finally {
        $env:POSTGRES_PASSWORD = $previousPostgresPassword
        $env:PGPASSWORD = $previousPgPassword
    }
    if ($container -cnotmatch '^[a-f0-9]{64}$') { throw 'Unknown disposable container identity' }
    $details = Read-DisposableFixture $container
    if ($details.Image -cne (Invoke-Docker @('image','inspect',$image,'--format','{{.Id}}'))) { throw 'Image identity mismatch' }
    $ready = $false
    for ($attempt=0;$attempt -lt 45;$attempt++) {
        $observed = & docker --context $DockerContext exec $container psql -X -qAt -h 127.0.0.1 -U $admin -d postgres -c 'SELECT current_database()' 2>$null
        if ($LASTEXITCODE -eq 0 -and $observed -ceq 'postgres') { $ready=$true; break }
        Start-Sleep -Seconds 1
    }
    if (!$ready) { throw 'Disposable PostgreSQL final TCP listener unavailable' }
    Assert-Pg 'postgres' $admin "SELECT current_setting('server_version_num')::int / 10000;" '18'
    Assert-Pg 'postgres' $admin "SELECT (EXISTS (SELECT 1 FROM pg_extension WHERE extname='postgis' AND extversion LIKE '3.7.%'))::text;" 'true'
    Assert-Pg 'postgres' $admin "SELECT (count(*)>0 AND bool_and(error IS NULL AND COALESCE(auth_method='scram-sha-256',false)))::text FROM pg_hba_file_rules;" 'true'
    Assert-Pg 'postgres' $admin "SELECT current_setting('password_encryption');" 'scram-sha-256'
    Assert-ScramAuthentication 'postgres' $admin
    Write-Output 'PG_FRESH_SCRAM_PASS tcp=yes socket=yes wrong_password_denied=yes'

    # Provision the three empty owner databases first so every subsequent
    # fresh ACL check sees the complete cluster boundary, not a partial fixture.
    $null = Invoke-Pg 'postgres' $admin "CREATE ROLE bthwani_identity_owner NOLOGIN NOINHERIT; CREATE ROLE bthwani_identity_runtime LOGIN NOINHERIT PASSWORD '$fixturePassword';"
    $null = Invoke-Pg 'postgres' $admin "CREATE ROLE bthwani_dsh_owner NOLOGIN NOINHERIT; CREATE ROLE bthwani_dsh_runtime LOGIN NOINHERIT PASSWORD '$fixturePassword'; CREATE ROLE bthwani_dsh_reader LOGIN NOINHERIT PASSWORD '$fixturePassword';"
    $null = Invoke-Pg 'postgres' $admin "CREATE ROLE bthwani_wlt_owner NOLOGIN NOINHERIT; CREATE ROLE bthwani_wlt_runtime LOGIN NOINHERIT PASSWORD '$fixturePassword'; CREATE ROLE bthwani_wlt_sandbox NOLOGIN NOINHERIT;"
    New-Database $identityDb 'bthwani_identity_owner' @('bthwani_identity_runtime')
    New-Database $dshDb 'bthwani_dsh_owner' @('bthwani_dsh_runtime','bthwani_dsh_reader')
    New-Database $wltDb 'bthwani_wlt_owner' @('bthwani_wlt_runtime')

    # Fresh Identity baseline and its dedicated serving role.
    Assert-Pg $identityDb $admin "SELECT (NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname LIKE 'postgis%'))::text;" 'true'
    Install-Baseline $identityDb 'identity' 'bthwani_identity_owner' $identitySchema
    Assert-Denied $identityDb 'bthwani_identity_runtime' "SELECT * FROM $identitySchema.auth_refresh_tokens;"
    $identityAcl = Read-Baseline 'identity' 'access' $identitySchema
    Assert-FreshAccessRejectsCrossOwnerGrant 'identity' $identityAcl
    Assert-Denied $identityDb 'bthwani_identity_runtime' "SELECT * FROM $identitySchema.auth_refresh_tokens;"
    $null = Invoke-Pg $identityDb $admin ("SET ROLE bthwani_identity_owner;" + [Environment]::NewLine + $identityAcl)
    $null = Invoke-Docker @('cp',$identityBinary,($container + ':/tmp/identity-db-proof'))
    $null = Invoke-Docker @('exec',$container,'chmod','755','/tmp/identity-db-proof')
    $verification = Invoke-Docker @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true','-e',"IDENTITY_DB_SCHEMA=$identitySchema",$container,
        'sh','-ec','export IDENTITY_TEST_DATABASE_URL="host=127.0.0.1 dbname=bthwani_identity_dev user=bthwani_identity_runtime password=$PGPASSWORD sslmode=disable"; exec /tmp/identity-db-proof verify-development-db')
    if ($verification -cne 'IDENTITY_DEVELOPMENT_DATABASE_PASS') { throw 'Identity native database verification did not pass' }
    Assert-OwnerAccess $identityDb 'bthwani_identity_runtime' $identitySchema "SELECT count(*) FROM $identitySchema.actors;" '0'
    Assert-Pg $identityDb 'bthwani_identity_runtime' "INSERT INTO $identitySchema.actors(id,status) VALUES ('acl-proof-actor','ACTIVE'); SELECT status FROM $identitySchema.actors WHERE id='acl-proof-actor' FOR NO KEY UPDATE;" 'ACTIVE'
    Assert-Denied $identityDb 'bthwani_identity_runtime' 'SET ROLE bthwani_identity_owner;'
    Assert-Denied $identityDb 'bthwani_identity_runtime' "UPDATE $identitySchema.actors SET status='DISABLED' WHERE false;"
    Assert-Denied $identityDb 'bthwani_identity_runtime' "DELETE FROM $identitySchema.auth_sessions WHERE false;"
    Assert-Denied $identityDb 'bthwani_identity_runtime' "SELECT * FROM $identitySchema.operator_passkey_audit;"
    Assert-Pg $identityDb 'bthwani_identity_runtime' "SELECT has_function_privilege('$identitySchema.deny_operator_admin_audit_mutation()', 'EXECUTE')::text;" 'false'
    Assert-ScramAuthentication $identityDb 'bthwani_identity_runtime'
    Write-Output 'PG_FRESH_IDENTITY_BASELINE=PASS dedicated_database=yes canonical_runtime_acl=yes development_role_proof=complete scram=yes'

    # Fresh DSH, nonempty native dump, restore to dedicated runtime database.
    New-Database $sourceDb 'bthwani_dsh_owner' @('bthwani_dsh_runtime','bthwani_dsh_reader')
    foreach ($database in @($sourceDb,$dshDb)) {
        $null = Invoke-Pg $database $admin 'CREATE EXTENSION postgis;'
        Assert-Pg $database $admin "SELECT (EXISTS (SELECT 1 FROM pg_extension WHERE extname='postgis' AND extversion LIKE '3.7.%'))::text;" 'true'
        Assert-Pg $database $admin "SELECT (public.ST_DWithin('SRID=4326;POINT(0 0)'::public.geography,'SRID=4326;POINT(0.001 0)'::public.geography,120,false) AND NOT public.ST_DWithin('SRID=4326;POINT(0 0)'::public.geography,'SRID=4326;POINT(0.001 0)'::public.geography,100,false))::text;" 'true'
    }
    Install-Baseline $sourceDb 'dsh' 'bthwani_dsh_owner' $dshSchema
    $null = Invoke-Pg $sourceDb $admin @"
SET ROLE bthwani_dsh_owner;
INSERT INTO $dshSchema.service_cities(id,active,timezone_name) VALUES ('preserved-city',true,'Asia/Aden');
INSERT INTO $dshSchema.verticals(id,active) VALUES ('restore-vertical',true),('restore-other',true);
INSERT INTO $dshSchema.catalog_categories(id,vertical_id,parent_id,name,active,version) VALUES
    ('restore-parent','restore-vertical',NULL,'Parent',true,1),
    ('restore-child','restore-vertical','restore-parent','Initial',true,1),
    ('restore-leaf','restore-vertical','restore-child','Leaf',false,1);
UPDATE $dshSchema.catalog_categories SET name='Child',version=2 WHERE id='restore-child';
INSERT INTO $dshSchema.stores(id,owner_actor_id,city_id,vertical_id,relation,name) VALUES
    ('restore-store-a','restore-merchant-a','preserved-city','restore-vertical','MARKETPLACE','Store A'),
    ('restore-store-b','restore-merchant-b','preserved-city','restore-vertical','DIRECT','Store B');
INSERT INTO $dshSchema.products(id,store_id,shared_vertical_id,name) VALUES
    ('restore-local','restore-store-a',NULL,'Local'),('restore-shared',NULL,'restore-vertical','Shared');
INSERT INTO $dshSchema.variants(id,product_id) VALUES
    ('restore-local-variant','restore-local'),('restore-variant','restore-shared');
INSERT INTO $dshSchema.offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,price_yer,stock_units) VALUES
    ('restore-offer-local','restore-store-a','restore-local','restore-local-variant','STORE_SCOPED',NULL,50,2),
    ('restore-offer-a','restore-store-a','restore-shared','restore-variant','SHARED','restore-vertical',275,9),
    ('restore-offer-b','restore-store-b','restore-shared','restore-variant','SHARED','restore-vertical',300,0);
INSERT INTO $dshSchema.employees(id,employer_kind,employer_id,display_name,department,job_title,start_date)
VALUES ('00000000-0000-4000-8000-000000000001','COMPANY','restore-employer','Restore Employee','Operations','Coordinator','2026-01-01');
INSERT INTO $dshSchema.employee_registration_audit(employer_kind,employer_id,employee_id,acting_actor_id,operation_id,request_hash)
VALUES ('COMPANY','restore-employer','00000000-0000-4000-8000-000000000001','restore-hr','00000000-0000-4000-8000-000000000002',decode(repeat('ab',32),'hex'));
UPDATE $dshSchema.public_revision SET revision=7 WHERE singleton;
GRANT USAGE ON SCHEMA $dshSchema TO bthwani_dsh_reader;
-- Runtime access is installed from the owner ACL only in the restored dedicated database.
GRANT SELECT ON $dshSchema.public_revision,$dshSchema.service_cities TO bthwani_dsh_reader;
"@
    Assert-DshReadback $sourceDb
    Assert-ScramAuthentication $sourceDb 'bthwani_dsh_runtime'
    Assert-ScramAuthentication $sourceDb 'bthwani_dsh_reader'
    $original = Read-DshSnapshot $sourceDb
    if (!$original -or $original -notmatch 'preserved-city') { throw 'Native DSH backup missing nonempty data' }
    Assert-Pg $dshDb $admin "SELECT (to_regnamespace('$dshSchema') IS NULL)::text;" 'true'
    $archive = '/tmp/dsh-owner.dump'
    $null = Invoke-Docker @('exec',$container,'pg_dump','-h','127.0.0.1','--format=custom',"--schema=$dshSchema",'-U',$admin,'-d',$sourceDb,'-f',$archive)
    $null = Invoke-Docker @('exec',$container,'pg_restore','-h','127.0.0.1','--exit-on-error','--single-transaction','-U',$admin,'-d',$dshDb,$archive)
    $restored = Read-DshSnapshot $dshDb
    $sourceAfter = Read-DshSnapshot $sourceDb
    if ($original -cne $sourceAfter) { throw 'Native DSH source dump changed' }
    if ($original -cne $restored) {
        Compare-Object ($original -split '\r?\n') ($restored -split '\r?\n') -CaseSensitive | Select-Object -First 30 | Format-Table -AutoSize | Out-Host
        throw 'Native DSH restore catalog/data mismatch'
    }
    # Prove canonical ordering cannot hide a changed value in either cyclic
    # relation: change one restored employee value and then restore it exactly.
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; UPDATE $dshSchema.employees SET end_date='2026-12-31' WHERE id='00000000-0000-4000-8000-000000000001';"
    if ($original -ceq (Read-DshSnapshot $dshDb)) { throw 'Native DSH snapshot failed to detect modified employee data' }
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; UPDATE $dshSchema.employees SET end_date=NULL WHERE id='00000000-0000-4000-8000-000000000001';"
    if ($original -cne (Read-DshSnapshot $dshDb)) { throw 'Native DSH snapshot did not recover exact employee data' }
    Write-Output 'PG_DSH_EMPLOYEE_RESTORE_PASS atomic_pair=yes data_mutation_detected=yes'
    Assert-DshReadback $dshDb
    $acl = Read-Baseline 'dsh' 'access' $dshSchema
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "SELECT revision FROM $dshSchema.public_revision;"
    Assert-FreshAccessRejectsCrossOwnerGrant 'dsh' $acl
    foreach ($fault in @(
        @{ Ddl="CREATE TABLE $dshSchema.unregistered_serving_relation(id integer);"; State='P0001'; Detail='DSH runtime read grants do not cover' },
        @{ Ddl="ALTER TABLE $dshSchema.catalog_shared_product_commands RENAME TO missing_serving_relation;"; State='42P01'; Detail='catalog_shared_product_commands' }
    )) {
        $sql = "SET ROLE bthwani_dsh_owner; $($fault.Ddl)" + [Environment]::NewLine + $acl
        $result = $sql | & docker --context $DockerContext exec -i $container psql -X -qAt -h 127.0.0.1 -U $admin -d $dshDb -v ON_ERROR_STOP=1 -v VERBOSITY=verbose --single-transaction -f - 2>&1
        $output = $result | Out-String
        if ($LASTEXITCODE -eq 0 -or $output -notmatch "\b$($fault.State)\b" -or $output -notmatch $fault.Detail) {
            throw "DSH ACL admitted invalid serving inventory or rejected it for the wrong reason: $output"
        }
        Assert-Denied $dshDb 'bthwani_dsh_runtime' "SELECT revision FROM $dshSchema.public_revision;"
    }
    $null = Invoke-Pg $dshDb $admin ("SET ROLE bthwani_dsh_owner;" + [Environment]::NewLine + $acl)
    # Exercise the exact notification repository SQL permissions in a rolled-back
    # transaction. No provider or persistent device registration participates.
    $pushProof = @"
BEGIN;
INSERT INTO $dshSchema.actor_push_devices(actor_id,actor_role,device_id,platform,provider,push_token,registered_at,revoked_at)
VALUES ('acl-proof-actor','customer','acl-device-01','android','expo','ExpoPushToken[synthetic-acl-proof]',transaction_timestamp(),NULL)
ON CONFLICT (actor_id,actor_role,device_id) DO UPDATE SET platform=EXCLUDED.platform,provider=EXCLUDED.provider,push_token=EXCLUDED.push_token,registered_at=transaction_timestamp(),revoked_at=NULL;
INSERT INTO $dshSchema.actor_push_devices(actor_id,actor_role,device_id,platform,provider,push_token,registered_at,revoked_at)
VALUES ('acl-proof-actor','customer','acl-device-01','android','expo','ExpoPushToken[synthetic-acl-rotated]',transaction_timestamp(),NULL)
ON CONFLICT (actor_id,actor_role,device_id) DO UPDATE SET platform=EXCLUDED.platform,provider=EXCLUDED.provider,push_token=EXCLUDED.push_token,registered_at=transaction_timestamp(),revoked_at=NULL;
UPDATE $dshSchema.actor_push_devices SET revoked_at=transaction_timestamp() WHERE actor_id='acl-proof-actor' AND actor_role='customer' AND device_id='acl-device-01' AND revoked_at IS NULL;
SELECT (count(*)=1 AND bool_and(revoked_at IS NOT NULL AND push_token='ExpoPushToken[synthetic-acl-rotated]'))::text FROM $dshSchema.actor_push_devices WHERE actor_id='acl-proof-actor';
ROLLBACK;
"@
    $pushResult = $pushProof | & docker --context $DockerContext exec -i $container psql -X -qAt -h 127.0.0.1 -U bthwani_dsh_runtime -d $dshDb -v ON_ERROR_STOP=1 -f -
    if ($LASTEXITCODE -ne 0 -or ($pushResult -join '').Trim() -cne 'true') { throw 'DSH push binding ACL proof failed' }
    Assert-Pg $dshDb 'bthwani_dsh_runtime' "SELECT count(*) FROM $dshSchema.actor_push_devices;" '0'
    foreach ($column in @('actor_id','actor_role','device_id')) {
        Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.actor_push_devices SET $column=$column WHERE false;"
    }
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "DELETE FROM $dshSchema.actor_push_devices WHERE false;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "TRUNCATE $dshSchema.actor_push_devices;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "INSERT INTO $dshSchema.actor_notifications(recipient_actor_id,event_id,kind,occurred_at) VALUES ('acl-proof-actor','captain-standing-1','CAPTAIN_STANDING_APPROVED',transaction_timestamp());"
    Write-Output 'PG_DSH_PUSH_ACL_PASS binding_write=yes immutable_identity=yes intent_insert_denied=yes rollback=yes'
    $withRuntimeAccess = Read-DshSnapshot $dshDb
    Assert-PgError $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.catalog_categories SET active=false,version=2 WHERE id='restore-parent';" '23514'
    Assert-PgError $dshDb 'bthwani_dsh_runtime' "INSERT INTO $dshSchema.catalog_categories(id,vertical_id,parent_id,name,active,version) VALUES ('restore-wrong-parent','restore-other','restore-parent','Invalid',true,1);" '23514'
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.catalog_categories SET parent_id=NULL WHERE id='restore-child';"
    Assert-DshCategoryHierarchy $dshDb 'bthwani_dsh_runtime'
    Assert-Pg $dshDb 'bthwani_dsh_runtime' "SELECT count(*) FROM $dshSchema.catalog_categories WHERE vertical_id='restore-other';" '0'
    Write-Output 'PG_DSH_CATEGORY_RESTORE_PASS depth=3 invalid_writes_rejected=3'
    Assert-Pg $dshDb 'bthwani_dsh_runtime' "SELECT count(*) FROM $dshSchema.customer_offer_states WHERE eligible;" '0'
    Assert-Pg $dshDb 'bthwani_dsh_runtime' "SELECT has_table_privilege('$dshSchema.customer_offer_states','UPDATE')::text;" 'false'
    Assert-PgError $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.customer_offer_states SET price_yer=1 WHERE false;" '55000'
    Assert-DshSharedCatalog $dshDb 'bthwani_dsh_runtime'
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.products SET store_id='restore-store-a' WHERE id='restore-shared';"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.offers SET product_id='restore-shared' WHERE id='restore-offer-local';"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.catalog_shared_product_commands SET reason='changed' WHERE false;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "DELETE FROM $dshSchema.catalog_shared_product_commands WHERE false;"
    Write-Output 'PG_DSH_SHARED_CATALOG_RESTORE_PASS stores=2 shared_variant=1 private_offer=1 immutable_bindings=yes'
    Assert-Pg $dshDb 'bthwani_dsh_runtime' "SELECT public.ST_DWithin('SRID=4326;POINT(0 0)'::public.geography,'SRID=4326;POINT(0.001 0)'::public.geography,120,false)::text;" 'true'
    Assert-Denied $dshDb 'bthwani_dsh_runtime' 'CREATE TABLE public.unauthorized_spatial_ddl(id integer);'
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "DELETE FROM $dshSchema.service_cities WHERE false;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.store_registration_terms SET body='unauthorized' WHERE false;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "UPDATE $dshSchema.store_operational_audit SET reason='unauthorized' WHERE false;"
    Assert-Denied $dshDb 'bthwani_dsh_runtime' "TRUNCATE $dshSchema.stores;"
    Assert-ScramAuthentication $dshDb 'bthwani_dsh_runtime'
    $null = Invoke-Docker @('cp',$binary,($container + ':/tmp/dsh-db-proof'))
    $null = Invoke-Docker @('exec',$container,'chmod','755','/tmp/dsh-db-proof')
    # Run the role-admission proof against the restored disposable owner.
    $roleTest = 'TestDedicatedDevelopmentRuntimePostgres'
    $rolePattern = '^' + $roleTest + '$'
    $listed = Invoke-Docker @('exec',$container,'/tmp/dsh-db-proof','-test.list',$rolePattern)
    if ($listed -cne $roleTest) { throw 'Native DSH development-role test is missing' }
    $result = Invoke-Docker @('exec','-e','BTHWANI_DSH_DEV_DB_PROOF=network-none-disposable',$container,
        '/tmp/dsh-db-proof','-test.v','-test.run',$rolePattern,'-test.count=1','-test.timeout=120s')
    $result | Write-Output
    Add-NativePassEvidence $dshPackage $roleTest $result
    Assert-DshReadback $dshDb
    if ($withRuntimeAccess -cne (Read-DshSnapshot $dshDb) -or $original -cne (Read-DshSnapshot $sourceDb)) { throw 'Restore verification mutated source or target' }
    Write-Output 'PG_FRESH_DSH_BASELINE_RESTORE=PASS native_catalog_and_data_parity=yes data_preserved=yes acl_denials=yes canonical_runtime_acl=yes development_role_proof=complete'

    # The complete local native Cart proof uses this disposable owner fixture.
    # In hosted CI the measured integration runner owns that same test;
    # the baseline, ACL, restore and connection matrix below are identical.
    if ($DockerContext -eq 'bthwani-lenovo') {
        $null = Invoke-Docker @('exec',$container,'mkdir','-p','/agent02/services/dsh/database')
        $null = Invoke-Docker @('cp',(Join-Path $root 'services/dsh/database/schema'),($container + ':/agent02/services/dsh/database/schema'))
        # The fresh DSH owner integration tests require the exact database
        # owner as session_user. Enable that isolated owner login only inside
        # this disposable cluster; serving roles remain separate and restricted.
        $null = Invoke-Pg 'postgres' $admin "ALTER ROLE bthwani_dsh_owner LOGIN PASSWORD '$fixturePassword';"
        Invoke-DshPostgresTest $dispatchBinary $dispatchPackage 'BTHWANI_DISPATCH_TEST_DATABASE_URL' 'TestCaptainDispatchRealPostgres'
        Invoke-DshPostgresTest $fulfillmentBinary $fulfillmentPackage 'BTHWANI_FULFILLMENT_TEST_DATABASE_URL' 'TestFulfillmentCustodyAndCompletionRealPostgres'
        Invoke-DshPostgresTest $fulfillmentHTTPBinary $httpPackage 'BTHWANI_DISPATCH_TEST_DATABASE_URL' 'TestFulfillmentRoutesJoinedPostgresHTTP'
        Invoke-DshPostgresTest $storeCaptainBinary $storeCaptainPackage 'BTHWANI_STORECAPTAIN_TEST_DATABASE_URL' 'TestStoreCaptainMembershipRealPostgres'
        # Reuse the existing Customer Cart owner test and its two disposable CI
        # databases; no permanent serving connection, no additional container.
        $null = Invoke-Pg 'postgres' $admin "CREATE ROLE bthwani_dsh_regression_owner LOGIN NOINHERIT PASSWORD '$fixturePassword';"
        New-Database 'bthwani_dsh_regression_test' 'bthwani_dsh_regression_owner' @('bthwani_dsh_regression_owner')
        New-Database 'bthwani_dsh_boundary_fixture' 'bthwani_dsh_regression_owner' @('bthwani_dsh_regression_owner')
        $null = Invoke-Pg 'bthwani_dsh_regression_test' $admin 'CREATE EXTENSION postgis; GRANT USAGE ON SCHEMA public TO bthwani_dsh_regression_owner;'
        Install-Baseline 'bthwani_dsh_boundary_fixture' 'dsh' 'bthwani_dsh_regression_owner' 'dsh_test_seed_boundary'
        $null = Invoke-Docker @('cp',$cartBinary,($container + ':/tmp/dsh-cart-proof'))
        $null = Invoke-Docker @('exec',$container,'chmod','755','/tmp/dsh-cart-proof')
        $cartTest = 'TestRealCustomerCartPostgres'
        $cartPattern = '^' + $cartTest + '$'
        if ((Invoke-Docker @('exec',$container,'/tmp/dsh-cart-proof','-test.list',$cartPattern)) -cne $cartTest) {
            throw 'Native Customer Cart test missing'
        }
        $cartResult = Invoke-Docker @('exec','-e','BTHWANI_ISOLATED_TEST_MODE=true','-e','DSH_CART_CI_TEST=true',$container,
            'sh','-ec','export BTHWANI_CI_DISPOSABLE_PASSWORD="$PGPASSWORD"; exec /tmp/dsh-cart-proof -test.v -test.run "^TestRealCustomerCartPostgres$" -test.count=1 -test.timeout=120s')
        $cartResult | Write-Output
        $cartLines = $cartResult -split '\r?\n'
        if ($cartLines -cnotcontains 'PASS' -or !($cartLines -cmatch ('^--- PASS: '+$cartTest+' \(')) -or
            !($cartLines -cmatch '^[ ]+--- PASS: TestRealCustomerCartPostgres/DeliveryServiceabilityOwnerReadback \(') -or
            !($cartLines -cmatch '^[ ]+--- PASS: TestRealCustomerCartPostgres/CheckoutReviewOwnerReadback \(') -or
            ($cartLines -cmatch '^\s*--- (SKIP|FAIL):')) {
            throw 'Native Customer Cart and spatial checkout proof did not pass'
        }
        Write-Output 'DSH_NATIVE_CART_SPATIAL_PASS owner_http=yes checkout=yes boundary=yes'
    }

    # Fresh WLT baseline; only the sandbox role remains dormant.
    # Existing owner integration tests own posting/decision/restore behavior.
    Assert-Pg $wltDb $admin "SELECT (NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname LIKE 'postgis%'))::text;" 'true'
    Install-Baseline $wltDb 'wlt' 'bthwani_wlt_owner' 'wlt' $true
    Assert-OwnerAccess $wltDb 'bthwani_wlt_runtime' 'wlt' 'SELECT count(*) FROM wlt.customer_wallet_balances;' '0'
    Assert-Denied $wltDb 'bthwani_wlt_runtime' 'SELECT * FROM wlt.wallet_funding_journal;'
    Assert-Pg $wltDb $admin "SELECT (has_function_privilege('bthwani_wlt_runtime','wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)','EXECUTE') AND has_function_privilege('bthwani_wlt_runtime','wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)','EXECUTE') AND NOT has_function_privilege('bthwani_wlt_runtime','wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)','EXECUTE'))::text;" 'true'
    Assert-Denied $wltDb 'bthwani_wlt_runtime' "SELECT wlt.apply_sandbox_wallet_funding('fixture-denied','fixture-actor',1,0,'customer','POST_SYNTHETIC',NULL);"
    Assert-Pg $wltDb $admin "SELECT (count(*)=1 AND bool_and(NOT rolcanlogin))::text FROM pg_roles WHERE rolname='bthwani_wlt_sandbox';" 'true'
    Assert-ScramAuthentication $wltDb 'bthwani_wlt_runtime'
    $null = Invoke-Docker @('cp',$wltBinary,"${container}:/tmp/wlt-runtime-proof")
    $null = Invoke-Docker @('cp',$dshServingBinary,"${container}:/tmp/dsh-serving-proof")
    $null = Invoke-Docker @('exec',$container,'chmod','755','/tmp/wlt-runtime-proof','/tmp/dsh-serving-proof')

    Assert-OwnerRuntimeAdmission -Owner dsh -Expected admit -DshPush $true
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER TABLE $dshSchema.actor_push_devices RENAME TO push_devices_unavailable;"
    Assert-OwnerRuntimeAdmission -Owner dsh -Expected deny-push -DshPush $true
    Assert-OwnerRuntimeAdmission -Owner dsh -Expected admit
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER TABLE $dshSchema.push_devices_unavailable RENAME TO actor_push_devices; REVOKE UPDATE (push_token) ON $dshSchema.actor_push_devices FROM bthwani_dsh_runtime;"
    Assert-OwnerRuntimeAdmission -Owner dsh -Expected deny-push -DshPush $true
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; GRANT UPDATE (push_token) ON $dshSchema.actor_push_devices TO bthwani_dsh_runtime;"
    Assert-OwnerRuntimeAdmission -Owner dsh -Expected admit -DshPush $true
    Write-Output 'PG_DSH_PUSH_ADMISSION_PASS missing_relation_denied=yes missing_update_denied=yes opt_out_independent=yes'

    # Public discovery must refuse the same missing projection in preflight
    # that HTTP readiness refuses, independently of the optional Cart feature.
    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false
    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $true
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER VIEW $dshSchema.customer_offer_states RENAME TO missing_public_offers;"
    try {
        Assert-OwnerRuntimeAdmission 'dsh' 'deny-discovery' $false $false
        Assert-OwnerRuntimeAdmission 'dsh' 'deny-discovery' $false $true
    } finally {
        $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER VIEW $dshSchema.missing_public_offers RENAME TO customer_offer_states;"
    }
    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER TABLE $dshSchema.store_operational_weekly_hours RENAME TO missing_public_schedule;"
    try {
        Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false
        Assert-OwnerRuntimeAdmission 'dsh' 'deny-discovery' $false $true
    } finally {
        $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; ALTER TABLE $dshSchema.missing_public_schedule RENAME TO store_operational_weekly_hours;"
    }
    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $true
    Write-Output 'PG_DSH_PUBLIC_PREFLIGHT_PASS missing_offer_denied=yes configured_schedule_denied=yes recovered=yes'

    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false $true
    $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; REVOKE UPDATE (job_title) ON $dshSchema.employees FROM bthwani_dsh_runtime;"
    try {
        Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false $false
        Assert-OwnerRuntimeAdmission 'dsh' 'deny-employees' $false $false $true
    } finally {
        $null = Invoke-Pg $dshDb $admin "SET ROLE bthwani_dsh_owner; GRANT UPDATE (job_title) ON $dshSchema.employees TO bthwani_dsh_runtime;"
    }
    Assert-OwnerRuntimeAdmission 'dsh' 'admit' $false $false $true
    Write-Output 'PG_DSH_EMPLOYEE_PREFLIGHT_PASS column_grant_denied=yes disabled_independent=yes recovered=yes'

    # Real connection matrix and native readiness rejection for every directed
    # cross-owner grant. This is the isolated fixture, never retained ACLs.
    $owners = @('identity','dsh','wlt')
    foreach ($source in $owners) {
        Assert-Pg "bthwani_${source}_dev" "bthwani_${source}_runtime" 'SELECT current_database()' "bthwani_${source}_dev"
        Assert-OwnerRuntimeAdmission $source 'admit'
        foreach ($target in $owners) {
            if ($source -eq $target) { continue }
            Assert-ConnectDenied "bthwani_${target}_dev" "bthwani_${source}_runtime"
        }
    }
    foreach ($source in $owners) {
        foreach ($target in $owners) {
            if ($source -eq $target) { continue }
            $targetDb = "bthwani_${target}_dev"
            $sourceRole = "bthwani_${source}_runtime"
            $null = Invoke-Pg 'postgres' $admin "GRANT CONNECT ON DATABASE $targetDb TO $sourceRole;"
            try {
                Assert-Pg $targetDb $sourceRole 'SELECT current_database()' $targetDb
                Assert-OwnerRuntimeAdmission $source 'deny'
                Assert-OwnerRuntimeAdmission $target 'deny'
            } finally {
                $null = Invoke-Pg 'postgres' $admin "REVOKE CONNECT ON DATABASE $targetDb FROM $sourceRole;"
            }
            Assert-ConnectDenied $targetDb $sourceRole
            Assert-OwnerRuntimeAdmission $source 'admit'
            Assert-OwnerRuntimeAdmission $target 'admit'
        }
    }
    Write-Output 'PG_OWNER_CONNECTION_MATRIX_PASS own=3 cross_denied=6 fault_cases=6 recovered=6'
    $decision = 'wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)'
    $null = Invoke-Pg $wltDb $admin "SET ROLE bthwani_wlt_owner; GRANT EXECUTE ON FUNCTION $decision TO PUBLIC; REVOKE EXECUTE ON FUNCTION $decision FROM bthwani_wlt_runtime;"
    Assert-WltRuntimeAdmission 'deny'
    $null = Invoke-Pg $wltDb $admin "SET ROLE bthwani_wlt_owner; REVOKE EXECUTE ON FUNCTION $decision FROM PUBLIC; GRANT EXECUTE ON FUNCTION $decision TO bthwani_wlt_runtime;"
    Assert-WltRuntimeAdmission 'admit'
    $null = Invoke-Pg $wltDb $admin 'GRANT bthwani_wlt_sandbox TO bthwani_wlt_runtime;'
    Assert-WltRuntimeAdmission 'deny'
    $null = Invoke-Pg $wltDb $admin 'REVOKE bthwani_wlt_sandbox FROM bthwani_wlt_runtime;'
    Assert-WltRuntimeAdmission 'admit'
    if (git diff --name-only $revision HEAD -- $inputs) { throw 'Fresh proof committed inputs changed' }
    if (git status --porcelain -- $inputs) { throw 'Fresh proof inputs changed' }
    Write-Output 'PG_FRESH_WLT_BASELINE=PASS dedicated_database=yes scoped_runtime=yes sandbox_dormant=yes'
} finally {
    try {
        if ($creationAttempted) { Remove-DisposableFixture }
    } finally {
        if ([IO.File]::Exists($binary)) { [IO.File]::Delete($binary) }
        if ([IO.File]::Exists($cartBinary)) { [IO.File]::Delete($cartBinary) }
        if ([IO.File]::Exists($identityBinary)) { [IO.File]::Delete($identityBinary) }
        if ([IO.File]::Exists($dshServingBinary)) { [IO.File]::Delete($dshServingBinary) }
        if ([IO.File]::Exists($dispatchBinary)) { [IO.File]::Delete($dispatchBinary) }
        if ([IO.File]::Exists($fulfillmentBinary)) { [IO.File]::Delete($fulfillmentBinary) }
        if ([IO.File]::Exists($storeCaptainBinary)) { [IO.File]::Delete($storeCaptainBinary) }
        if ([IO.File]::Exists($fulfillmentHTTPBinary)) { [IO.File]::Delete($fulfillmentHTTPBinary) }
        if ([IO.File]::Exists($wltBinary)) { [IO.File]::Delete($wltBinary) }
        Pop-Location
    }
}
if ($DockerContext -eq 'default') {
    $receipt = Join-Path $root 'coverage/go-fresh-tests.tsv'
    $writer = [IO.StreamWriter]::new([IO.FileStream]::new($receipt,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None),[Text.UTF8Encoding]::new($false))
    try {
        $writer.WriteLine("revision"+[char]9+$revision)
        foreach ($entry in ($nativePassed | Sort-Object -CaseSensitive)) { $writer.WriteLine($entry) }
    } finally { $writer.Dispose() }
}
Write-Output 'PG_FRESH_BASELINE_RESTORE_PASS all_three_fresh=yes dsh_restore=yes disposable_cleanup=verified retained_data=untouched'
