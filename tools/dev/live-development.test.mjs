import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("./live-development.ps1", import.meta.url));

function runPowerShell(body) {
  const quoted = script.replaceAll("'", "''");
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; . '" + quoted + "'; " + body], {
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      ProgramFiles: resolve(tmpdir(), "bthwani-test-program-files"),
      LOCALAPPDATA: resolve(tmpdir(), "bthwani-test-local-app-data"),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test("launcher declares the runtime required by native Vite link resolution", () => {
  const result = runPowerShell("$tokens=$null; $errors=$null; $ast=[System.Management.Automation.Language.Parser]::ParseFile('" + script.replaceAll("'", "''") + "',[ref]$tokens,[ref]$errors); $app=@(Get-AppDefinitions)[3]; [pscustomobject]@{minimum=$ast.ScriptRequirements.RequiredPSVersion.ToString();cli=$app.CliScript;child=$app.ChildScript;args=$app.DevArguments;parseErrors=$errors.Count}|ConvertTo-Json -Compress");
  assert.equal(result.parseErrors, 0);
  assert.equal(result.minimum, "7.2");
  // This is the application's installed executable on disk, not a root module import.
  const viteFile = resolve(import.meta.dirname, "../../apps/control-panel/node_modules/vite/bin/vite.js");
  assert.equal(realpathSync(result.cli), realpathSync(viteFile));
  assert.equal(result.child, null);
  assert.equal(result.args, "--host 127.0.0.1 --port 13000 --strictPort");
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
    [pscustomobject]@{states=$states;profile=$c.Profile -ceq (Join-Path $env:LOCALAPPDATA 'BThwani/Chrome-Development');port=$c.Port;url=$c.Url}|ConvertTo-Json -Compress
`);
  assert.deepEqual(result, {states:["task missing; explicit setup required","missing","conflict","starting","ready","conflict","conflict","conflict","conflict","conflict","starting","conflict"],profile:true,port:9222,url:"http://localhost:13000/"});
});

test("native app admission accepts the manifest and Expo cache reset only, with exact executable and listener", () => {
  const result = runPowerShell(String.raw`$app=@(Get-AppDefinitions)[0]; $node='native-node.exe'; $command='node "'+(Join-Path $app.Directory 'node_modules/.bin/../expo/bin/cli')+'" start --dev-client --localhost --port '+$app.Port; $owner=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine=$command;ProcessId=10}; $listener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=10}; $foreign=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=11}; $wild=[pscustomobject]@{LocalAddress='0.0.0.0';LocalPort=$app.Port;OwningProcess=10}; $states=@((Get-AppState $app @() @() $node),(Get-AppState $app @($owner) @() $node),(Get-AppState $app @($owner) @($listener) $node),(Get-AppState $app @($owner) @($foreign) $node),(Get-AppState $app @($owner,$owner) @($listener) $node),(Get-AppState $app @($owner) @($wild) $node)); $owner.ExecutablePath='foreign-node.exe'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.ExecutablePath=$node; foreach($invalid in @(($command+' --host lan'),($command+' --port 9999'),$command.Replace('--localhost','--lan'),$command.Replace(' start ',' start another-project '),($command+' extra-script'))){$owner.CommandLine=$invalid;$states+=Get-AppState $app @($owner) @($listener) $node}; $owner.CommandLine=$command+' --clear'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.CommandLine=$command+' --clear --clear'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.CommandLine=$command+' --host lan'; $states+=Get-AppState $app @($owner) @() $node; $owner.CommandLine=$command.Replace('node ','node --inspect '); $states+=Get-AppState $app @($owner) @() $node; $states+=Get-AppState $app @($owner) @($listener) $node; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", ...Array(9).fill("conflict"), "ready", ...Array(4).fill("conflict")]);
});

test("Operator Vite listener must be the exact installed CLI and native executable without foreign children", () => {
  const result = runPowerShell(String.raw`$app=@(Get-AppDefinitions)[3]; $node='native-node.exe'; $cmd='node "'+(Join-Path $app.Directory 'node_modules/vite/bin/vite.js')+'" --host 127.0.0.1 --port '+$app.Port+' --strictPort'; $owner=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine=$cmd;ProcessId=10}; $child=[pscustomobject]@{Name='node.exe';ExecutablePath=$node;CommandLine='node "'+$app.Directory+'\foreign.js"';ProcessId=11;ParentProcessId=10}; $listener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=10}; $childListener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=11}; $states=@((Get-AppState $app @($owner) @($listener) $node),(Get-AppState $app @($owner,$child) @($childListener) $node)); $owner.ExecutablePath='foreign-node.exe'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.ExecutablePath=$node; $owner.CommandLine=$cmd+' --host'; $states+=Get-AppState $app @($owner) @($listener) $node; $owner.CommandLine=$cmd; $listener.LocalAddress='0.0.0.0'; $states+=Get-AppState $app @($owner) @($listener) $node; ConvertTo-Json -InputObject $states -Compress`);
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

test("native SSH recovers a confirmed silent exit but not denial or unknown startup failure", () => {
  const result = runPowerShell(String.raw`
    $script:state='ready'; $script:starts=0
    function Get-ForwardState { $script:state }
    function Start-Forward {
      $script:starts++
      $p=[pscustomobject]@{Id=30;HasExited=$false;ExitCode=1}
      $p|Add-Member ScriptMethod Dispose {}
      [pscustomobject]@{Process=$p;ErrorRead=[Threading.Tasks.Task]::FromResult('');Confirmed=$false}
    }
    $s=New-ForwardSession
    $s.Owned=Start-Forward
    $script:starts=0
    $foreign=@(3211,3212,3213|ForEach-Object{[pscustomobject]@{LocalPort=$_;OwningProcess=31}})
    Update-ForwardSession $s @() $foreign 'ssh.exe'
    $foreignConfirmed=$s.Owned.Confirmed
    $owned=@(3211,3212,3213|ForEach-Object{[pscustomobject]@{LocalPort=$_;OwningProcess=30}})
    Update-ForwardSession $s @() $owned 'ssh.exe'
    $confirmed=$s.Owned.Confirmed
    $s.Owned.Process.HasExited=$true;$script:state='conflict'
    Update-ForwardSession $s @() @() 'ssh.exe'
    $conflictStarts=$script:starts
    $script:state='missing'
    Update-ForwardSession $s @() @() 'ssh.exe'
    $restarted=$script:starts
    $s.Owned.Process.HasExited=$true
    Update-ForwardSession $s @() @() 'ssh.exe' 3>$null
    $startupBlocked=$s.Blocked
    $s=New-ForwardSession;$s.Owned=Start-Forward;$s.Owned.Confirmed=$true;$s.Owned.Process.HasExited=$true
    $s.Owned.ErrorRead=[Threading.Tasks.Task]::FromResult('permission denied; connection reset')
    Update-ForwardSession $s @() @() 'ssh.exe' 3>$null
    [pscustomobject]@{foreignConfirmed=$foreignConfirmed;confirmed=$confirmed;conflictStarts=$conflictStarts;restarted=$restarted;startupBlocked=$startupBlocked;deniedBlocked=$s.Blocked;dispositions=@((Get-ForwardExitDisposition 1 '' $true),(Get-ForwardExitDisposition 1 '' $false),(Get-ForwardExitDisposition 255 'connection reset' $false),(Get-ForwardExitDisposition 255 'host key verification failed; connection reset' $true),(Get-ForwardExitDisposition 1 'unknown' $true))}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result,{foreignConfirmed:false,confirmed:true,conflictStarts:0,restarted:1,startupBlocked:true,deniedBlocked:true,dispositions:["recover","unclassified","recover","denied","unclassified"]});
});
test("Compose observation reports independent owner failure, rejects conflicts and never proposes starts", () => {
  const result = runPowerShell(String.raw`$dir='D:\samrim\infra'; $rows=@(foreach($s in 'postgres','identity','dsh','wlt','mailpit'){[pscustomobject]@{Project='bthwani-live';Service=$s;Name="bthwani-live-$s-1";Labels="com.docker.compose.oneoff=False,com.docker.compose.project.working_dir=$dir";State='running';Health='healthy';ExitCode=0}}); $states=@(Get-ComposeObservation $rows $dir); $rows[3].State='restarting';$rows[3].Health='';$states+=Get-ComposeObservation $rows $dir; $rows[3].State='exited';$rows[3].ExitCode=1;$states+=Get-ComposeObservation $rows $dir; $rows[3].ExitCode=0;$states+=Get-ComposeObservation $rows $dir; $states+=Get-ComposeObservation @($rows|Where-Object Service -ne 'wlt') $dir; $states+=Get-ComposeObservation ($rows+@($rows[0])) $dir; $states+=Get-ComposeObservation $rows 'C:\foreign'; ConvertTo-Json -InputObject $states -Compress`);
  const prefix = "postgres=healthy; identity=healthy; dsh=healthy; wlt=";
  const suffix = "; mailpit=healthy; payment-mock=not provisioned";
  assert.deepEqual(result, [
    prefix + "healthy" + suffix,
    prefix + "restarting; explicit diagnosis required" + suffix,
    prefix + "exited (1); explicit owner procedure required" + suffix,
    prefix + "exited (0); explicit owner procedure required" + suffix,
    prefix + "missing; explicit owner procedure required" + suffix,
    "conflicting native Compose inventory", "conflicting native Compose inventory",
  ]);
});

test("Compose Watch admits only the exact native selected executable and pair", () => {
  const result = runPowerShell(String.raw`$docker='C:\Docker\docker.exe'; $selected='C:\Native\docker-compose.exe'; $tail=(Get-ComposeWatchArguments)-join ' '; $client=[pscustomobject]@{Name='docker.exe';ExecutablePath=$docker;CommandLine='"'+$docker+'" '+$tail;ProcessId=30}; $plugin=[pscustomobject]@{Name='docker-compose.exe';ExecutablePath=$selected;CommandLine='docker-compose.exe '+$tail;ProcessId=31;ParentProcessId=30}; $states=@((Get-ComposeWatchState @() $docker $selected),(Get-ComposeWatchState @($client) $docker $selected),(Get-ComposeWatchState @($client,$plugin) $docker $selected),(Get-ComposeWatchState @($plugin) $docker $selected),(Get-ComposeWatchState @($client,$plugin,$client) $docker $selected),(Get-ComposeWatchState @($client,$plugin) $docker '')); $plugin.ExecutablePath='C:\Foreign\docker-compose.exe'; $states+=Get-ComposeWatchState @($client,$plugin) $docker $selected; $plugin.ExecutablePath=$null; $states+=Get-ComposeWatchState @($client,$plugin) $docker $selected; $plugin.ExecutablePath=$selected; $plugin.ParentProcessId=999; $states+=Get-ComposeWatchState @($client,$plugin) $docker $selected; $client.CommandLine=$client.CommandLine.Replace('identity dsh wlt','identity wlt'); $states+=Get-ComposeWatchState @($client) $docker $selected; ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", "conflict", "conflict", "unverified", "conflict", "conflict", "conflict", "conflict"]);
});

test("native Docker selection rejects ambiguous, absent, relative and erroneous plugin records", () => {
  const result = runPowerShell(String.raw`$p=[IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) 'docker-compose.exe')); $valid=[pscustomobject]@{Name='compose';Path=$p}; $native=Read-ComposePluginPath (ConvertTo-Json -InputObject @($valid) -Compress); $rejected=@(foreach($value in @('not-json','[]','{}',(ConvertTo-Json -InputObject @($valid,$valid) -Compress),(ConvertTo-Json -InputObject @([pscustomobject]@{Name='compose';Path='docker-compose.exe'}) -Compress),(ConvertTo-Json -InputObject @([pscustomobject]@{Name='compose';Path=$p;Err='invalid'}) -Compress),(ConvertTo-Json -InputObject @([pscustomobject]@{Name='other';Path=$p}) -Compress))){try{Read-ComposePluginPath $value|Out-Null;$false}catch{$true}}); [pscustomobject]@{selected=($native -ceq $p);rejected=$rejected}|ConvertTo-Json -Compress`);
  assert.deepEqual(result, {selected:true,rejected:[true,true,true,true,true,true,true]});
});

test("native Watch admission, catch-up, future-only fallback, transient recovery and denial", () => {
  const result = runPowerShell(String.raw`
    $root=Join-Path ([IO.Path]::GetTempPath()) ('bthwani-compose-test-'+[guid]::NewGuid())
    $null=New-Item -ItemType Directory -Path (Join-Path $root 'infra')
    $null=New-Item -ItemType File -Path (Join-Path $root 'infra/.env.live')
    try {
      $script:events=@(); $script:pluginJson='[]'; $script:containerRows=''; $script:failure=''
      $selected=[IO.Path]::GetFullPath((Join-Path $root 'docker-compose.exe')); $docker='C:\Docker\docker.exe'
      $tail=(Get-ComposeWatchArguments)-join ' '; $client=[pscustomobject]@{Name='docker.exe';ExecutablePath=$docker;CommandLine='"'+$docker+'" '+$tail;ProcessId=30}; $plugin=[pscustomobject]@{Name='docker-compose.exe';ExecutablePath=$selected;CommandLine='docker-compose.exe '+$tail;ProcessId=31;ParentProcessId=30}
      $hash='a'*64
      $script:hashRows=(@('postgres','identity','dsh','wlt','mailpit','payment-mock')|ForEach-Object{"$_ $hash"}) -join [char]10
      $rows=@(foreach($owner in 'postgres','identity','dsh','wlt','mailpit','payment-mock'){[pscustomobject]@{Project='bthwani-live';Service=$owner;Name="bthwani-live-$owner-1";Labels=('com.docker.compose.oneoff=False,com.docker.compose.config-hash='+$hash+',com.docker.compose.project.working_dir='+ (Join-Path $root 'infra'));State='running';Health='healthy';ExitCode=0}})
      function Set-Inventory($rows){$script:containerRows=($rows|ForEach-Object{ConvertTo-Json -InputObject $_ -Compress}) -join [char]10}
      Set-Inventory $rows
      function Start-NativeCompose($Docker,[string[]]$Arguments,[switch]$Capture,[switch]$Watch){
        $kind=if('info' -in $Arguments){'plugin'}elseif('ps' -in $Arguments){'containers'}elseif('config' -in $Arguments){'config'}elseif('watch' -in $Arguments){if('--no-up' -in $Arguments){'future:'+($Arguments[-1])}else{'converge:'+($Arguments[-1])}}else{throw 'unexpected native mutation'}
        $script:events+=$kind; $p=[pscustomobject]@{Id=30;HasExited=(!$Watch);ExitCode=0}; $p|Add-Member ScriptMethod Dispose {}; $p|Add-Member ScriptMethod Kill {$this.HasExited=$true;$this.ExitCode=1}
        $output=if($kind -eq 'plugin'){$script:pluginJson}elseif($kind -eq 'containers'){$script:containerRows}elseif($kind -eq 'config'){$script:hashRows}else{''}
        if($script:failure -and !$Watch){$p.ExitCode=1}
        [pscustomobject]@{Process=$p;Since=[datetime]::UtcNow;Output=$(if(!$Watch){[Threading.Tasks.Task]::FromResult([string]$output)});ErrorRead=$(if(!$Watch){[Threading.Tasks.Task]::FromResult([string]$script:failure)});Failure='';Enabled=$false}
      }
      function Take-Events {$r=@($script:events); $script:events=@(); $r}
      function Tick($s,$procs){1..4|ForEach-Object{Update-ComposeSession $s $procs $docker 3>$null}}
      $invalid=New-ComposeSession; Tick $invalid @(); $first=@(Take-Events)
      $script:pluginJson=ConvertTo-Json -InputObject @([pscustomobject]@{Name='compose';Path=$selected}) -Compress
      $script:failure='permission denied'; $denied=New-ComposeSession; Tick $denied @(); $denial=@(Take-Events); $script:failure=''
      $ready=New-ComposeSession; Tick $ready @($client,$plugin); $second=@(Take-Events)
      $plugin.ExecutablePath='C:\Foreign\docker-compose.exe'; $foreign=New-ComposeSession; Tick $foreign @($client,$plugin); $third=@(Take-Events)
      $new=New-ComposeSession; Tick $new @(); $fourth=@(Take-Events)
      $new.Watch.Enabled=$true; $new.Watch.Process.HasExited=$true; $new.Watch.Process.ExitCode=1; Update-ComposeSession $new @() $docker 3>$null; $new.NextProbe=[datetime]::MinValue; Tick $new @(); $fifth=@(Take-Events)
      $new.Watch.Process.HasExited=$true; $new.Watch.Process.ExitCode=1; Update-ComposeSession $new @() $docker 3>$null; $new.NextProbe=[datetime]::MinValue; Tick $new @(); $fallback=@(Take-Events)
      $new.Watch.Process.HasExited=$true; $new.Watch.Process.ExitCode=1; $new.Watch.Failure='transport'; Update-ComposeSession $new @() $docker 3>$null; $new.NextProbe=[datetime]::MinValue; Tick $new @(); $recovered=@(Take-Events)
      $new.Watch.Failure='denied'; $new.Watch.Process.HasExited=$false; Update-ComposeSession $new @() $docker 3>$null; $new.NextProbe=[datetime]::MinValue; Tick $new @(); $afterDenial=@(Take-Events)
      $rows[3].State='exited';$rows[3].Health='';$rows[3].ExitCode=1;Set-Inventory $rows; $refused=New-ComposeSession; Tick $refused @(); $refusedEvents=@(Take-Events)
      $rows[3].State='running';$rows[3].Health='healthy';$rows[3].ExitCode=0
      Set-Inventory @($rows|Where-Object Service -ne 'wlt'); $missing=New-ComposeSession; Tick $missing @(); $sixth=@(Take-Events)
      $rows[0].Health='unhealthy';Set-Inventory $rows; $db=New-ComposeSession; Tick $db @(); $seventh=@(Take-Events)
      $rows[0].Health='healthy';$rows[2].Labels=$rows[2].Labels.Replace($hash,('b'*64));Set-Inventory $rows
      $drift=New-ComposeSession; Tick $drift @(); $eighth=@(Take-Events)
      [pscustomobject]@{first=$first;invalidBlocked=$invalid.Blocked;denial=$denial;blocked=$denied.Blocked;second=$second;ready=$ready.State;third=$third;foreign=$foreign.State;fourth=$fourth;fifth=$fifth;fallback=$fallback;recovered=$recovered;afterDenial=$afterDenial;refused=$refusedEvents;sixth=$sixth;seventh=$seventh;eighth=$eighth;driftState=$drift.State;services=@(Get-ComposeWatchServices $rows (Get-ComposeConfigHashes $script:hashRows));failureKinds=@((Get-NativeDockerFailure 'host key verification failed; connection refused'),(Get-NativeDockerFailure 'connection reset'),(Get-NativeDockerFailure 'build failed'))}|ConvertTo-Json -Depth 6 -Compress
    } finally { Remove-Item -LiteralPath $root -Recurse -Force }
  `);
  const observation = "postgres=healthy; identity=healthy; dsh=healthy; wlt=healthy; mailpit=healthy; payment-mock=healthy";
  const converge = ["plugin","containers","config","converge:payment-mock"];
  const future = ["plugin","containers","config","future:payment-mock"];
  assert.deepEqual(result, {first:["plugin"],invalidBlocked:false,denial:["plugin"],blocked:true,second:["plugin","containers"],ready:observation+"; Watch ready",third:["plugin","containers"],foreign:observation+"; Watch conflict",fourth:converge,fifth:converge,fallback:future,recovered:converge,afterDenial:[],refused:future,sixth:converge,seventh:converge,eighth:converge,driftState:observation+"; Watch missing; starting native Watch (identity, payment-mock)",services:["identity","payment-mock"],failureKinds:["denied","transport","other"]});
});

test("native Watch lifecycle drains both actual process streams before classifying exit", () => {
  const result = runPowerShell(String.raw`
    $pwsh=(Get-Process -Id $PID).Path
    $output=[IO.StringWriter]::new();$errors=[IO.StringWriter]::new()
    $originalOut=[Console]::Out;$originalError=[Console]::Error
    $results=@()
    try {
      [Console]::SetOut($output);[Console]::SetError($errors)
      foreach($command in @(
        '[Console]::Out.WriteLine("Watch enabled"); [Console]::Error.WriteLine("connection reset"); exit 1',
        '[Console]::Out.WriteLine("Watch enabled"); [Console]::Error.WriteLine("host key verification failed"); [Console]::Out.WriteLine("connection reset"); exit 1',
        '[Console]::Out.WriteLine("#1 Watch enabled"); [Console]::Error.WriteLine("Build failed"); exit 1'
      )){
        $watch=Start-NativeCompose $pwsh @('-NoProfile','-Command',$command) -Watch
        try{
          if(!$watch.Process.WaitForExit(5000)){throw 'native diagnostic fixture timed out'}
          $end=[datetime]::UtcNow.AddSeconds(5)
          do{Read-NativeWatchDiagnostics $watch;if(!$watch.Output -and !$watch.ErrorRead){break};Start-Sleep -Milliseconds 10}while([datetime]::UtcNow -lt $end)
          $results+=[pscustomobject]@{enabled=$watch.Enabled;failure=$watch.Failure;drained=(!$watch.Output -and !$watch.ErrorRead);exit=$watch.Process.ExitCode}
        }finally{if(!$watch.Process.HasExited){$watch.Process.Kill($true)};$watch.Process.Dispose()}
      }
    }finally{[Console]::SetOut($originalOut);[Console]::SetError($originalError);$output.Dispose();$errors.Dispose()}
    ConvertTo-Json -InputObject $results -Compress
  `);
  assert.deepEqual(result, [
    {enabled:true,failure:"transport",drained:true,exit:1},
    {enabled:true,failure:"denied",drained:true,exit:1},
    {enabled:false,failure:"",drained:true,exit:1},
  ]);
});
test("completed native Compose phases advance in one bounded maintenance pass", () => {
  const result = runPowerShell(String.raw`
    $script:events=@();$script:inventories=0
    function Get-CimInstance { param($ClassName,$ErrorAction);$script:inventories++;@() }
    function Update-ComposeSession($Session,$Processes,$Docker){
      $script:events+=@('plugin','containers','config','watch')[$script:events.Count]
      if($script:events.Count -lt 4){
        $p=[pscustomobject]@{};$p|Add-Member ScriptMethod WaitForExit {param($ms) $true}
        $Session.Inventory=[pscustomobject]@{Process=$p}
      }else{$Session.Inventory=$null}
    }
    $s=New-ComposeSession; Invoke-ComposeMaintenance $s @() 'docker.exe'
    $complete=$script:events;$refresh=$script:inventories
    $script:events=@();$script:inventories=0
    function Update-ComposeSession($Session,$Processes,$Docker){
      $script:events+='slow'
      $p=[pscustomobject]@{};$p|Add-Member ScriptMethod WaitForExit {param($ms) $false}
      $Session.Inventory=[pscustomobject]@{Process=$p}
    }
    $s=New-ComposeSession;Invoke-ComposeMaintenance $s @() 'docker.exe'
    [pscustomobject]@{complete=$complete;refresh=$refresh;slow=$script:events;slowRefresh=$script:inventories;pending=[bool]$s.Inventory}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, {complete:["plugin","containers","config","watch"],refresh:3,slow:["slow"],slowRefresh:0,pending:true});
});
test("native Watch idle wait drains output and wakes on an exited child", () => {
  const result = runPowerShell(String.raw`
    $watch=Start-NativeCompose (Get-Process -Id $PID).Path @('-NoProfile','-Command','[Console]::Out.WriteLine("Watch enabled"); exit 1') -Watch
    $compose=New-ComposeSession;$compose.Watch=$watch
    $writer=[IO.StringWriter]::new();$original=[Console]::Out
    try{
      if(!$watch.Process.WaitForExit(5000)){throw 'native fixture timed out'}
      [Console]::SetOut($writer)
      $clock=[Diagnostics.Stopwatch]::StartNew()
      Wait-LiveConnections $compose
      $elapsed=$clock.ElapsedMilliseconds
      $result=[pscustomobject]@{enabled=$watch.Enabled;exited=$watch.Process.HasExited;woke=($elapsed -lt 4000)}
    }finally{[Console]::SetOut($original);$writer.Dispose();if(!$watch.Process.HasExited){$watch.Process.Kill($true)};$watch.Process.Dispose()}
    $result|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, {enabled:true,exited:true,woke:true});
});
test("shared connection loop does not start app servers, browser pages or Android activities", () => {
  const result = runPowerShell(String.raw`
    $script:adbCalls=@(); $script:unexpected=@()
    $env:ANDROID_SERIAL='test-device'
    function Get-Command { param($Name,$ErrorAction); [pscustomobject]@{Source=$Name} }
    function Get-CimInstance { param($ClassName,$ErrorAction); @() }
    function Get-NetTCPConnection { param($State,$ErrorAction); @() }
    function Get-ForwardState { 'ready' }
    function Get-ScheduledTask { param($TaskName,$TaskPath,$ErrorAction); $null }
    function Start-ScheduledTask { $script:unexpected+='task'; throw 'implicit task startup' }
    function Start-Process { $script:unexpected+='process'; throw 'implicit application startup' }
    function Start-Forward { $script:unexpected+='forward'; throw 'unexpected forward startup' }
    function Update-ComposeSession { param($Session,$Processes,$Docker); $Session.State='ready'; $script:composeObserved=$true }
    function Get-OwnerHealthReady { $true }
    function Invoke-RestMethod { $script:unexpected+='http'; throw 'implicit CDP navigation or Expo launch' }
    function Invoke-AndroidBridgeClient($Adb, $Arguments, $Clock, $BudgetMs) {
      if(!$script:composeObserved -or $Adb -ne 'adb.exe' -or $BudgetMs -ne 4000){$script:unexpected+='admission'}
      $script:adbCalls+=($Arguments -join ' ')
      if($Arguments[0] -eq 'devices'){return [pscustomobject]@{Success=$true; Lines=@('test-device device')}}
      if($Arguments[2] -eq 'reverse' -and $Arguments[3] -eq '--list'){
        $ports=if($script:repairScenario){3211,3212,3213,8081}else{3211,3212,3213,8081,8082,8083}
        return [pscustomobject]@{Success=$true; Lines=@($ports | ForEach-Object {"UsbFfs tcp:$_ tcp:$_"})}
      }
      if($script:repairScenario -and $Arguments[3] -eq '--no-rebind'){
        return [pscustomobject]@{Success=$false; Lines=@()}
      }
      $script:unexpected+='adb'; throw 'unexpected Android command'
    }
    Invoke-LiveConnections -Once 6>$null
    $healthy=$script:adbCalls; $script:adbCalls=@(); $script:composeObserved=$false; $script:repairScenario=$true
    Invoke-LiveConnections -Once 6>$null
    [pscustomobject]@{healthy=$healthy;uncertain=$script:adbCalls;unexpected=$script:unexpected}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result, {
    healthy:["devices", "-s test-device reverse --list"],
    uncertain:["devices", "-s test-device reverse --list", "-s test-device reverse --no-rebind tcp:8082 tcp:8082", "-s test-device reverse --list"],
    unexpected:[],
  });
});

test("owner health observation uses the original loopback endpoint and never follows redirects", async () => {
  const requests = [];
  const statuses = [200, 200, 503, 302];
  let healthCount = 0;
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url !== "/health") {
      response.writeHead(200).end("unrelated listener");
      return;
    }
    const status = statuses[healthCount++];
    if (status === 302) response.writeHead(status, { Location: "/unrelated" }).end();
    else response.writeHead(status).end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const port = server.address().port;
    const quoted = script.replaceAll("'", "''");
    const command = "$ErrorActionPreference='Stop'; . '" + quoted + "'; @(1..4 | ForEach-Object { Get-OwnerHealthReady " + port + " }) | ConvertTo-Json -Compress";
    const { stdout } = await promisify(execFile)("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 30000 });
    assert.deepEqual(JSON.parse(stdout), [true, true, false, false]);
    assert.deepEqual(requests, ["/health", "/health", "/health", "/health"]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("native Android bridge has a shared deadline and never publishes failed or expired stdout", () => {
  const result = runPowerShell(String.raw`$pwsh=(Get-Process -Id $PID).Path
    $prefix=@('-NoProfile','-NonInteractive','-Command')
    $ok=Invoke-AndroidBridgeClient $pwsh ($prefix+@("Write-Output 'first'; Write-Output 'second'")) ([Diagnostics.Stopwatch]::StartNew()) 5000
    $failed=Invoke-AndroidBridgeClient $pwsh ($prefix+@("Write-Output 'untrusted'; exit 7")) ([Diagnostics.Stopwatch]::StartNew()) 5000
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $timeout=Invoke-AndroidBridgeClient $pwsh ($prefix+@("Write-Output 'partial'; Start-Sleep -Seconds 12")) $clock 1200
    $elapsed=$clock.ElapsedMilliseconds
    $exhausted=Invoke-AndroidBridgeClient 'cannot-be-started' @() $clock 1
    [pscustomobject]@{ok=$ok;failed=$failed;timeout=$timeout;elapsed=$elapsed;exhausted=$exhausted}|ConvertTo-Json -Depth 5 -Compress`);
  assert.deepEqual(result.ok, { Success: true, Lines: ["first", "second"] });
  assert.deepEqual(result.failed, { Success: false, Lines: [] });
  assert.deepEqual(result.timeout, { Success: false, Lines: [] });
  assert.ok(result.elapsed < 7000, `hung client blocked for ${result.elapsed} ms`);
  assert.deepEqual(result.exhausted, { Success: false, Lines: [] });
});

test("scoped owner source admission rejects missing, drifted, unhealthy and ambiguous resources", () => {
  const result = runPowerShell(String.raw`
    . (Join-Path $root 'tools/dev/update-owner.ps1') -Service identity
    $dir=Join-Path $root 'infra';$hash='a'*64
    $hashes=@{}; $rows=@()
    foreach($name in 'postgres','identity','dsh','wlt','mailpit','payment-mock'){
      $hashes[$name]=$hash
      $rows+=[pscustomobject]@{Project='bthwani-live';Service=$name;Name="bthwani-live-$name-1";ID=('b'*64);State='running';Health='healthy';Labels="com.docker.compose.oneoff=False,com.docker.compose.config-hash=$hash,com.docker.compose.project.working_dir=$dir"}
    }
    function Reject($name,$inputRows){try{Get-ScopedOwnerAdmission $name $inputRows $hashes $dir|Out-Null;$false}catch{$true}}
    $scopes=@(foreach($name in 'identity','dsh','wlt','payment-mock'){(@((Get-ScopedOwnerAdmission $name $rows $hashes $dir).Keys|Sort-Object) -join ',')})
    $missing=Reject 'wlt' @($rows|Where-Object Service -ne 'wlt')
    $optional=Reject 'payment-mock' @($rows|Where-Object Service -ne 'payment-mock')
    $rows[1].Health='unhealthy';$unhealthy=Reject 'dsh' $rows;$independent=!(Reject 'payment-mock' $rows)
    $rows[1].Health='healthy';$rows[2].Labels=$rows[2].Labels.Replace($hash,('c'*64));$drift=Reject 'wlt' $rows
    $rows[2].Labels=$rows[2].Labels.Replace(('c'*64),$hash)
    $ambiguous=Reject 'identity' ($rows+@($rows[1]))
    $rows[1].ID='b'*12;$short=Reject 'identity' $rows;$rows[1].ID='b'*64
    $rows[1].State='exited';$rows[1].Health='';$refused=!(Reject 'identity' $rows);$blockedDependency=Reject 'dsh' $rows
    [pscustomobject]@{scopes=$scopes;missing=$missing;optional=$optional;unhealthy=$unhealthy;independent=$independent;drift=$drift;ambiguous=$ambiguous;short=$short;refused=$refused;blockedDependency=$blockedDependency}|ConvertTo-Json -Compress
  `);
  assert.deepEqual(result,{scopes:["identity,postgres","dsh,identity,postgres","dsh,identity,postgres,wlt","payment-mock"],missing:true,optional:true,unhealthy:true,independent:true,drift:true,ambiguous:true,short:true,refused:true,blockedDependency:true});
});

test("scoped owner update builds and admits before replacing, preserving unchanged or refused candidates", () => {
  const result = runPowerShell(String.raw`
    . (Join-Path $root 'tools/dev/update-owner.ps1') -Service identity
    function Read-ScopedOwnerAdmission($name) {
      $script:reads++
      $id=if($script:replaced -or ($script:scenario -eq 'inventory' -and $script:reads -gt 1)){'c'*64}else{'b'*64}
      $state=if($script:scenario -eq 'refused'){'exited'}else{'running'}
      @{identity=[pscustomobject]@{ID=$id;State=$state;Health=$(if($state -eq 'running'){'healthy'}else{''});Labels='canonical'};
        postgres=[pscustomobject]@{ID=('a'*64);State='running';Health='healthy';Labels='canonical'}}
    }
    function Read-ScopedOwnerManifest($reference,[switch]$Image) {
      $old='sha256:'+('d'*64);$new='sha256:'+('e'*64)
      if(!$Image){if($script:replaced){return $new};return $old}
      $script:images++
      if($script:scenario -in 'same','refused'){return $old}
      if($script:scenario -eq 'candidate' -and $script:images -gt 1){return 'sha256:'+('f'*64)}
      return $new
    }
    function Assert-ScopedOwnerWriter {
      if($script:scenario -eq 'conflict'){throw 'conflicting writer'}
    }
    function Invoke-OwnerCompose([string[]]$Arguments) {
      $script:calls+=($Arguments -join ' ')
      if($Arguments[0] -eq 'build' -and $script:scenario -eq 'build'){throw 'failed build'}
      if($Arguments[0] -eq 'run' -and $script:scenario -eq 'admission'){throw 'failed admission'}
      if($Arguments[0] -eq 'up'){$script:replaced=$true}
    }
    $rows=@()
    foreach($scenario in 'same','refused','build','admission','candidate','inventory','conflict','success','inspect'){
      $script:scenario=$scenario;$script:calls=@();$script:images=0;$script:reads=0;$script:replaced=$false
      $ok=$true
      try{Invoke-ScopedOwnerUpdate identity -InspectOnly:($scenario -eq 'inspect') 6>$null|Out-Null}catch{$ok=$false}
      $rows+=[pscustomobject]@{name=$scenario;ok=$ok;calls=@($script:calls)}
    }
    ConvertTo-Json -InputObject $rows -Depth 4 -Compress
  `);
  const build="build identity", admit="run --rm --no-deps --pull never -T identity verify-development-db", up="up -d --no-build --no-deps --pull never --wait identity";
  assert.deepEqual(result,[
    {name:"same",ok:true,calls:[build]},
    {name:"refused",ok:false,calls:[build]},
    {name:"build",ok:false,calls:[build]},
    {name:"admission",ok:false,calls:[build,admit]},
    {name:"candidate",ok:false,calls:[build,admit]},
    {name:"inventory",ok:false,calls:[build,admit]},
    {name:"conflict",ok:false,calls:[]},
    {name:"success",ok:true,calls:[build,admit,up]},
    {name:"inspect",ok:true,calls:[]},
  ]);
});
