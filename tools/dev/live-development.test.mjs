import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./live-development.ps1", import.meta.url));

function runPowerShell(body) {
  const quoted = script.replaceAll("'", "''");
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; . '" + quoted + "'; " + body], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test("launcher declares the runtime required by native Next link resolution", () => {
  const result = runPowerShell("$tokens=$null; $errors=$null; $ast=[System.Management.Automation.Language.Parser]::ParseFile('" + script.replaceAll("'", "''") + "',[ref]$tokens,[ref]$errors); $app=@(Get-AppDefinitions)[3]; [pscustomobject]@{minimum=$ast.ScriptRequirements.RequiredPSVersion.ToString();child=$app.ChildScript;parseErrors=$errors.Count}|ConvertTo-Json -Compress");
  assert.equal(result.parseErrors, 0);
  assert.equal(result.minimum, "7.2");
  // This is the application's installed executable on disk, not a root module import.
  const serverFile = resolve(import.meta.dirname, "../../apps/control-panel/node_modules/next/dist/server/lib/start-server.js");
  assert.equal(result.child, realpathSync(serverFile));
});

test("only missing reverse mappings can be restored; unrelated and conflicting mappings are untouched", () => {
  const result = runPowerShell(String.raw`$p = @(Get-ReversePlan @('UsbFfs tcp:8081 tcp:8081','UsbFfs tcp:8082 tcp:9999','UsbFfs tcp:9000 tcp:9000') @(8081,8082,8083)); ConvertTo-Json -InputObject $p -Compress`);
  assert.deepEqual(result, [
    { Port: 8081, State: "ready" },
    { Port: 8082, State: "conflict" },
    { Port: 8083, State: "missing" },
  ]);
});

test("Android selection never silently switches to a second device", () => {
  const result = runPowerShell(String.raw`$lines=@('List of devices attached','first device','second device','third unauthorized'); $results=@((Get-AndroidDevice $lines ''),(Get-AndroidDevice $lines 'second'),(Get-AndroidDevice @('second device') 'first'),(Get-AndroidDevice @('first device','third offline') '')); ConvertTo-Json -InputObject $results -Compress`);
  assert.deepEqual(result, [null, "second", null, "first"]);
});

test("Chrome uses the persistent development directory and one native task; rejects foreign or ambiguous listeners", () => {
  const result = runPowerShell(String.raw`
    $c=Get-DevelopmentChromeConfiguration (@(Get-AppDefinitions)[3])
    $task=[pscustomobject]@{Actions=@([pscustomobject]@{Execute=$c.Executable;Arguments=$c.Arguments});Settings=[pscustomobject]@{MultipleInstances='IgnoreNew'};Principal=[pscustomobject]@{LogonType='Interactive'};State='Ready'}
    $owner=[pscustomobject]@{Name='chrome.exe';ExecutablePath=$c.Executable;CommandLine=('"'+$c.Executable+'" '+$c.Arguments);ProcessId=10;SessionId=1}
    $listener=[pscustomobject]@{LocalPort=9222;LocalAddress='127.0.0.1';OwningProcess=10}
    $states=@((Get-DevelopmentChromeState $c $null @() @() 1),(Get-DevelopmentChromeState $c $task @() @() 1),(Get-DevelopmentChromeState $c $task @() @($listener) 1),(Get-DevelopmentChromeState $c $task @($owner) @() 1),(Get-DevelopmentChromeState $c $task @($owner) @($listener) 1),(Get-DevelopmentChromeState $c $task @($owner,$owner) @($listener) 1),(Get-DevelopmentChromeState $c $task @($owner) @($listener) 2))
    $listener.LocalAddress='0.0.0.0'; $states+=Get-DevelopmentChromeState $c $task @($owner) @($listener) 1
    $listener.LocalAddress='127.0.0.1'; $listener.OwningProcess=11; $states+=Get-DevelopmentChromeState $c $task @($owner) @($listener) 1
    $listener.OwningProcess=10; $task.Actions[0].Arguments+=' --remote-debugging-port=9999'; $states+=Get-DevelopmentChromeState $c $task @($owner) @($listener) 1
    $task.Actions[0].Arguments=$c.Arguments; $task.State='Running'; $states+=Get-DevelopmentChromeState $c $task @() @() 1
    $task.State='Ready'; $task.Settings.MultipleInstances='Parallel'; $states+=Get-DevelopmentChromeState $c $task @($owner) @($listener) 1
    [pscustomobject]@{states=$states;profile=$c.Profile.EndsWith('BThwani\Chrome-Development');port=$c.Port;url=$c.Url}|ConvertTo-Json -Compress
`);
  assert.deepEqual(result, {states:["task missing; explicit setup required","missing","conflict","starting","ready","conflict","conflict","conflict","conflict","conflict","starting","conflict"],profile:true,port:9222,url:"http://localhost:13000/"});
});

test("native app admission requires the exact manifest invocation, executable and listener", () => {
  const result = runPowerShell(String.raw`$app=@(Get-AppDefinitions)[0]; $node='native-node.exe'; $command='node "'+(Join-Path $app.Directory 'node_modules/.bin/../expo/bin/cli')+'" start --dev-client --localhost --port '+$app.Port; $owner=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine=$command;ProcessId=10}; $listener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=10}; $foreign=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=11}; $wild=[pscustomobject]@{LocalAddress='0.0.0.0';LocalPort=$app.Port;OwningProcess=10}; $states=@((Get-AppState $app @() @() $node),(Get-AppState $app @($owner) @() $node),(Get-AppState $app @($owner) @($listener) $node),(Get-AppState $app @($owner) @($foreign) $node),(Get-AppState $app @($owner,$owner) @($listener) $node),(Get-AppState $app @($owner) @($wild) $node)); $owner.ExecutablePath='foreign-node.exe'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.ExecutablePath=$node; foreach($invalid in @(($command+' --host lan'),($command+' --port 9999'),$command.Replace('--localhost','--lan'),$command.Replace(' start ',' start another-project '),($command+' extra-script'))){$owner.CommandLine=$invalid;$states+=Get-AppState $app @($owner) @($listener) $node}; $owner.CommandLine=$command+' --host lan'; $states+=Get-AppState $app @($owner) @() $node; $owner.CommandLine=$command.Replace('node ','node --inspect '); $states+=Get-AppState $app @($owner) @() $node; $states+=Get-AppState $app @($owner) @($listener) $node; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", ...Array(12).fill("conflict")]);
});

test("Next child listener must be the exact installed server entry and native executable", () => {
  const result = runPowerShell(String.raw`$app=@(Get-AppDefinitions)[3]; $app | Add-Member -Force -NotePropertyName ChildScript -NotePropertyValue (Join-Path $app.Directory 'node_modules/next/dist/server/lib/start-server.js'); $node='native-node.exe'; $cmd='node "'+(Join-Path $app.Directory 'node_modules/next/dist/bin/next')+'" dev -H 127.0.0.1 -p '+$app.Port; $parent=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine=$cmd;ProcessId=10}; $childCmd='node "'+$app.ChildScript+'"'; $child=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine=$childCmd;ProcessId=11;ParentProcessId=10}; $listener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=11}; $states=@((Get-AppState $app @($parent,$child) @($listener) $node)); $child.ExecutablePath='foreign-node.exe'; $states+=Get-AppState $app @($parent,$child) @($listener) $node; $child.ExecutablePath=$node; $child.CommandLine=$childCmd+' extra'; $states+=Get-AppState $app @($parent,$child) @($listener) $node; $child.CommandLine='node "'+(Join-Path $app.Directory 'foreign/next/dist/server/lib/start-server.js')+'"'; $states+=Get-AppState $app @($parent,$child) @($listener) $node; $child.CommandLine=$childCmd; $child.ParentProcessId=12; $states+=Get-AppState $app @($parent,$child) @($listener) $node; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["ready", "conflict", "conflict", "conflict", "conflict"]);
});

test("SSH reuse admits only the documented owner transport and exact listener ownership", () => {
  const result = runPowerShell(String.raw`$ssh='C:\Windows\System32\OpenSSH\ssh.exe'; $cmd='"'+$ssh+'" -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -L 127.0.0.1:3211:127.0.0.1:3211 -L 127.0.0.1:3212:127.0.0.1:3212 -L 127.0.0.1:3213:127.0.0.1:3213 bthwani-docker'; $owner=[pscustomobject]@{Name='ssh.exe';ExecutablePath=$ssh;CommandLine=$cmd;ProcessId=20}; $listeners=@(3211,3212,3213|ForEach-Object{[pscustomobject]@{LocalPort=$_;LocalAddress='127.0.0.1';OwningProcess=20}}); $states=@((Get-ForwardState @() @() $ssh),(Get-ForwardState @($owner) @() $ssh),(Get-ForwardState @($owner) $listeners $ssh),(Get-ForwardState @($owner) @($listeners[0]) $ssh),(Get-ForwardState @() $listeners $ssh)); $owner.CommandLine=$cmd.Replace('-o ServerAliveInterval=20','-o ConnectTimeout=8 -o ServerAliveInterval=20'); $states += Get-ForwardState @($owner) $listeners $ssh; $owner.CommandLine=$cmd; $owner.ExecutablePath='C:\Other\ssh.exe'; $states += Get-ForwardState @($owner) $listeners $ssh; $owner.ExecutablePath=$ssh; $states += Get-ForwardState @($owner,$owner) $listeners $ssh; $listeners[0].LocalAddress='0.0.0.0'; $states += Get-ForwardState @($owner) $listeners $ssh; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", "starting", "conflict", "ready", "conflict", "conflict", "conflict"]);
});

test("SSH reuse rejects contradictory, duplicate and additional arguments", () => {
  const result = runPowerShell(String.raw`$ssh='C:\Windows\System32\OpenSSH\ssh.exe'; $cmd='"'+$ssh+'" -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -L 127.0.0.1:3211:127.0.0.1:3211 -L 127.0.0.1:3212:127.0.0.1:3212 -L 127.0.0.1:3213:127.0.0.1:3213 bthwani-docker'; $owner=[pscustomobject]@{Name='ssh.exe';ExecutablePath=$ssh;CommandLine=$cmd;ProcessId=20}; $listeners=@(3211,3212,3213|ForEach-Object{[pscustomobject]@{LocalPort=$_;LocalAddress='127.0.0.1';OwningProcess=20}}); $commands=@($cmd.Replace('StrictHostKeyChecking=yes','StrictHostKeyChecking=no'),$cmd.Replace('-NT','-NT -o StrictHostKeyChecking=no'),$cmd.Replace('-NT','-NT -o BatchMode=no'),$cmd.Replace('-NT','-NT -o StrictHostKeyChecking=yes'),$cmd.Replace('bthwani-docker','-L 127.0.0.1:3214:127.0.0.1:3214 bthwani-docker'),$cmd.Replace('bthwani-docker','-R 9000:127.0.0.1:3211 bthwani-docker'),$cmd.Replace('-L ','-l '),($cmd+' ignored-command')); $states=@(foreach($command in $commands){$owner.CommandLine=$command; Get-ForwardState @($owner) $listeners $ssh}); ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, Array(8).fill("conflict"));
});

test("SSH refuses ambiguous forwarding before a selected listener binds", () => {
  const result = runPowerShell(`$ssh='ssh.exe'; $owner=[pscustomobject]@{Name='ssh.exe';ExecutablePath=$ssh;CommandLine='';ProcessId=20}; $commands=@('ssh.exe -NT -L 127.0.0.1:3211:127.0.0.1:9999 bthwani-docker','ssh.exe -NT -L 0.0.0.0:3212:127.0.0.1:3212 bthwani-docker','ssh.exe -NT -L 127.0.0.1:4321:127.0.0.1:4321 bthwani-docker'); $states=@(foreach($command in $commands){$owner.CommandLine=$command; Get-ForwardState @($owner) @() $ssh}); ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["conflict", "conflict", "missing"]);
});

// Permanent regression coverage for the owner launcher lifecycle.
test("app recovery retries bounded failures, resets after readiness, and never duplicates an active owner", () => {
  const result = runPowerShell(String.raw`
    $now = [datetime]::UtcNow
    $recovery = New-AppRecoveryState
    $initial = Test-AppLaunchAllowed 'missing' $false $recovery $now
    Register-AppLaunchAttempt $recovery $now
    $due = $recovery.NextAttempt
    $beforeRetry = @(Test-AppLaunchAllowed 'missing' $false $recovery $now)
    $atRetry = @(
      (Test-AppLaunchAllowed 'missing' $false $recovery $due),
      (Test-AppLaunchAllowed 'missing' $true $recovery $due),
      (Test-AppLaunchAllowed 'conflict' $false $recovery $due),
      (Test-AppLaunchAllowed 'starting' $false $recovery $due)
    )
    Register-AppLaunchAttempt $recovery $due
    $secondDelay = ($recovery.NextAttempt - $due).TotalSeconds
    Register-AppLaunchAttempt $recovery $recovery.NextAttempt
    $exhausted = Test-AppLaunchAllowed 'missing' $false $recovery $now.AddHours(1)
    Reset-AppRecoveryState $recovery
    $reset = Test-AppLaunchAllowed 'missing' $false $recovery $now
    [pscustomobject]@{
      initial=$initial; firstDelay=($due-$now).TotalSeconds; secondDelay=$secondDelay
      beforeRetry=$beforeRetry; atRetry=$atRetry; exhausted=$exhausted; reset=$reset
    } | ConvertTo-Json -Compress`);
  assert.deepEqual(result, {
    initial: true, firstDelay: 5, secondDelay: 10, beforeRetry: [false],
    atRetry: [true, false, false, false], exhausted: false, reset: true,
  });
});

test("Android launch requests belong to the selected device and exact Metro process generation", () => {
  const result = runPowerShell(String.raw`
    $s=New-AndroidLaunchSession
    $app=@(Get-AppDefinitions)[0]
    $start=[datetime]::UtcNow
    $owner=[pscustomobject]@{ProcessId=10;CreationDate=$start}
    $listener=[pscustomobject]@{LocalPort=$app.Port;LocalAddress='127.0.0.1';OwningProcess=10}
    $first=Get-AndroidMetroGeneration $app @($owner) @($listener)
    Set-AndroidLaunchDevice $s 'first'
    $s.Requested[$app.Folder]=$first
    Set-AndroidLaunchDevice $s 'first'
    $same=$s.Requested[$app.Folder] -ceq $first
    $owner.CreationDate=$start.AddSeconds(1)
    $next=Get-AndroidMetroGeneration $app @($owner) @($listener)
    $changed=$next -cne $s.Requested[$app.Folder]
    $owner.ProcessId=11
    $listener.OwningProcess=11
    $replacement=(Get-AndroidMetroGeneration $app @($owner) @($listener)) -cne $next
    $missing=$null -eq (Get-AndroidMetroGeneration $app @() @($listener))
    $ambiguous=$null -eq (Get-AndroidMetroGeneration $app @($owner) @($listener,$listener))
    $listener.LocalAddress='0.0.0.0'
    $foreign=$null -eq (Get-AndroidMetroGeneration $app @($owner) @($listener))
    Set-AndroidLaunchDevice $s ''
    $disconnected=$s.Requested.Count
    Set-AndroidLaunchDevice $s 'first'
    $s.Requested[$app.Folder]=$first
    Set-AndroidLaunchDevice $s 'second'
    [pscustomobject]@{same=$same;changed=$changed;replacement=$replacement;missing=$missing;ambiguous=$ambiguous;foreign=$foreign;disconnected=$disconnected;switched=$s.Requested.Count;device=$s.Device}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, { same: true, changed: true, replacement: true, missing: true, ambiguous: true, foreign: true, disconnected: 0, switched: 0, device: "second" });
});

test("native inspector observations distinguish matching, missing, ambiguous and unavailable targets", () => {
  const result = runPowerShell(String.raw`
    $app=@(Get-AppDefinitions)[0]
    function Invoke-RestMethod { param($Uri,$TimeoutSec,[switch]$NoProxy) if ($script:fail) {throw 'unavailable'}; return ,$script:targets }
    $matching=[pscustomobject]@{appId=$app.AppId;type='node'}
    $foreign=[pscustomobject]@{appId='foreign';type='node'}
    $wrongType=[pscustomobject]@{appId=$app.AppId;type='page'}
    $script:targets=@($foreign,$wrongType)
    $missing=Get-AndroidInspectorState $app
    $script:targets=@($matching,$foreign)
    $connected=Get-AndroidInspectorState $app
    $script:targets=@($matching,$matching)
    $ambiguous=Get-AndroidInspectorState $app
    $script:fail=$true
    $unavailable=Get-AndroidInspectorState $app
    [pscustomobject]@{missing=$missing;connected=$connected;ambiguous=$ambiguous;unavailable=$unavailable}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, { missing: "inspector not connected", connected: "inspector connected", ambiguous: "inspector ambiguous", unavailable: "inspector unavailable" });
});

test("Android reconciliation retries only pre-dispatch failures and never replays an uncertain launch", () => {
  const result = runPowerShell(String.raw`
    $s=New-AndroidLaunchSession
    $app=@(Get-AppDefinitions)[0]
    $script:preflight='unavailable'
    $script:calls=0
    $script:fail=$false
    function Invoke-RestMethod {
      param($Uri,$TimeoutSec,[switch]$NoProxy)
      if($script:preflight -eq 'unavailable'){throw 'Expo not ready'}
      $origin=[uri]::EscapeDataString("http://127.0.0.1:$($app.Port)")
      $id=if($script:preflight -eq 'foreign'){'foreign.app'}else{$app.AppId}
      [pscustomobject]@{appId=$id;runtime='custom';url="test://expo-development-client/?__expo_url=$origin"}
    }
    function adb {
      $global:LASTEXITCODE=0
      if($args[3] -eq 'pm'){
        if($script:preflight -eq 'missing'){$global:LASTEXITCODE=1;return}
        return 'package:/data/app/example/base.apk'
      }
      if($args[3] -ne 'am'){throw 'unexpected command'}
      $script:calls++
      if($script:fail){$global:LASTEXITCODE=1;return 'Error: unknown'}
      return 'Status: ok'
    }
    Set-AndroidLaunchDevice $s 'first'
    $states=@(
      (Sync-AndroidLaunch $s 'adb' 'first' $app '1' 'inspector connected'),
      (Sync-AndroidLaunch $s 'adb' 'first' $app '1' 'inspector not connected'),
      (Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector ambiguous'),
      (Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector unavailable'),
      (Sync-AndroidLaunch $s 'adb' 'foreign' $app '2' 'inspector not connected'),
      (Sync-AndroidLaunch $s 'adb' 'first' $app '' 'inspector not connected'),
      (Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector not connected')
    )
    $script:preflight='foreign'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector not connected'
    $script:preflight='missing'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector not connected'
    $script:preflight='ready'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector not connected'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '2' 'inspector not connected'
    $script:fail=$true
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '3' 'inspector not connected'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '3' 'inspector not connected'
    $script:fail=$false
    Set-AndroidLaunchDevice $s ''
    Set-AndroidLaunchDevice $s 'first'
    $states+=Sync-AndroidLaunch $s 'adb' 'first' $app '3' 'inspector not connected'
    [pscustomobject]@{states=$states;calls=$script:calls}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, {states:[
    "existing runtime reused", "launch already reconciled", "inspector observation inconclusive",
    "inspector observation inconclusive", "transport not ready", "transport not ready",
    "Expo not ready", "Expo launch identity mismatch: customer", "Missing installed development client: customer",
    "requested", "launch already reconciled", "Android launch not confirmed: customer", "launch already reconciled", "requested",
  ],calls:3});
});

test("Compose Watch reuses one native client/plugin pair and refuses partial or competing watchers", () => {
  const result = runPowerShell(String.raw`$docker='C:\Docker\docker.exe'; $tail=(Get-ComposeWatchArguments)-join ' '; $client=[pscustomobject]@{Name='docker.exe';ExecutablePath=$docker;CommandLine='"'+$docker+'" '+$tail;ProcessId=30}; $plugin=[pscustomobject]@{Name='docker-compose.exe';CommandLine='docker-compose.exe '+$tail;ProcessId=31;ParentProcessId=30}; $states=@((Get-ComposeWatchState @() $docker),(Get-ComposeWatchState @($client) $docker),(Get-ComposeWatchState @($client,$plugin) $docker),(Get-ComposeWatchState @($plugin) $docker),(Get-ComposeWatchState @($client,$plugin,$client) $docker)); $plugin.ParentProcessId=999; $states+=Get-ComposeWatchState @($client,$plugin) $docker; $client.CommandLine=$client.CommandLine.Replace('identity dsh wlt','identity'); $states+=Get-ComposeWatchState @($client) $docker; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", "conflict", "conflict", "conflict", "conflict"]);
});

test("Compose start plan preserves running services and does not create missing or failed containers", () => {
  const result = runPowerShell(String.raw`$dir='D:\samrim\infra'; $rows=@(foreach($s in 'postgres','identity','dsh','wlt','mailpit'){[pscustomobject]@{Project='bthwani-live';Service=$s;Name="bthwani-live-$s-1";Labels="com.docker.compose.oneoff=False,com.docker.compose.project.working_dir=$dir";State='running';Health='healthy';ExitCode=0}}); $ready=Get-ComposeStartPlan $rows $dir; $rows[2].State='exited';$rows[2].Health='';$start=Get-ComposeStartPlan $rows $dir; $rows[2].ExitCode=1;$failed=Get-ComposeStartPlan $rows $dir; $rows[2].ExitCode=0;$missing=Get-ComposeStartPlan @($rows|Where-Object Service -ne 'identity') $dir; $duplicate=Get-ComposeStartPlan ($rows+@($rows[0])) $dir; $foreign=Get-ComposeStartPlan $rows 'C:\foreign'; ConvertTo-Json -InputObject @($ready,$start,$failed,$missing,$duplicate,$foreign) -Depth 4 -Compress`);
  assert.deepEqual(result, [
    { State: "ready", Start: [] },
    { State: "start", Start: ["dsh"] },
    { State: "needs native diagnosis", Start: [] },
    { State: "missing provisioned container; explicit owner procedure required", Start: [] },
    { State: "conflict", Start: [] },
    { State: "conflict", Start: [] },
  ]);
});

test("Chrome opens only missing ready app origins without changing existing routes", () => {
  const result = runPowerShell(String.raw`$apps=@(Get-AppDefinitions); $states=@{customer='ready';merchant='ready';captain='missing';'control-panel'='ready'}; $pages=@([pscustomobject]@{type='page';url='http://localhost:8081/cart'},[pscustomobject]@{type='page';url='http://localhost:13000/workspace'},[pscustomobject]@{type='worker';url='http://localhost:8082/'},[pscustomobject]@{type='page';url='http://localhost:80820/'}); $first=@(Get-MissingWebApps $apps $states $pages | ForEach-Object Folder); $states.captain='ready'; $second=@(Get-MissingWebApps $apps $states $pages | ForEach-Object Folder); [pscustomobject]@{first=$first;second=$second}|ConvertTo-Json -Compress`);
  assert.deepEqual(result, {first:["merchant"],second:["merchant","captain"]});
});
