import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./live-development.ps1", import.meta.url));
const windows = process.platform === "win32";

function runPowerShell(body) {
  const quoted = script.replaceAll("'", "''");
  const result = spawnSync("pwsh", ["-NoProfile", "-Command", "$ErrorActionPreference='Stop'; . '" + quoted + "'; " + body], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test("only missing reverse mappings can be restored; unrelated and conflicting mappings are untouched", { skip: !windows }, () => {
  const result = runPowerShell(String.raw`$p = @(Get-ReversePlan @('UsbFfs tcp:8081 tcp:8081','UsbFfs tcp:8082 tcp:9999','UsbFfs tcp:9000 tcp:9000') @(8081,8082,8083)); ConvertTo-Json -InputObject $p -Compress`);
  assert.deepEqual(result, [
    { Port: 8081, State: "ready" },
    { Port: 8082, State: "conflict" },
    { Port: 8083, State: "missing" },
  ]);
});

test("Android selection never silently switches to a second device", { skip: !windows }, () => {
  const result = runPowerShell(String.raw`$lines=@('List of devices attached','first device','second device','third unauthorized'); $results=@((Get-AndroidDevice $lines ''),(Get-AndroidDevice $lines 'second'),(Get-AndroidDevice @('second device') 'first'),(Get-AndroidDevice @('first device','third offline') '')); ConvertTo-Json -InputObject $results -Compress`);
  assert.deepEqual(result, [null, "second", null, "first"]);
});

test("Chrome profile resolution selects exactly the configured account and rejects ambiguous or unsafe directories", { skip: !windows }, () => {
  const result = runPowerShell(String.raw`$cache=[pscustomobject]@{'Default'=[pscustomobject]@{user_name='other@example.test'};'Profile 1'=[pscustomobject]@{user_name='operator@example.test'}}; $selected=Get-ChromeProfileDirectory $cache 'operator@example.test'; $rejected=@(); foreach($account in '','missing@example.test'){try{Get-ChromeProfileDirectory $cache $account | Out-Null; $rejected += $false}catch{$rejected += $true}}; $cache | Add-Member -NotePropertyName 'Profile 2' -NotePropertyValue ([pscustomobject]@{user_name='operator@example.test'}); try{Get-ChromeProfileDirectory $cache 'operator@example.test' | Out-Null;$rejected += $false}catch{$rejected += $true}; $unsafe=[pscustomobject]@{'..Other'=[pscustomobject]@{user_name='operator@example.test'}}; try{Get-ChromeProfileDirectory $unsafe 'operator@example.test' | Out-Null;$rejected += $false}catch{$rejected += $true}; [pscustomobject]@{profile=$selected;rejected=$rejected}|ConvertTo-Json -Compress`);
  assert.deepEqual(result, { profile: "Profile 1", rejected: [true, true, true, true] });
});

test("native app listener identity rejects foreign owners, duplicate processes and non-loopback binds", { skip: !windows }, () => {
  const result = runPowerShell(String.raw`$app=@(Get-AppDefinitions)[0]; $command='node "'+(Join-Path $app.Directory 'node_modules\.bin\..\expo\bin\cli')+'" start --dev-client --localhost --port '+$app.Port; $owner=[pscustomobject]@{Name='node.exe';CommandLine=$command;ProcessId=10}; $listener=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=10}; $foreign=[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$app.Port;OwningProcess=11}; $wild=[pscustomobject]@{LocalAddress='0.0.0.0';LocalPort=$app.Port;OwningProcess=10}; $states=@((Get-AppState $app @() @()),(Get-AppState $app @($owner) @()),(Get-AppState $app @($owner) @($listener)),(Get-AppState $app @($owner) @($foreign)),(Get-AppState $app @($owner,$owner) @($listener)),(Get-AppState $app @($owner) @($wild))); ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", "conflict", "conflict", "conflict"]);
});

test("SSH reuse requires the exact owner forwarding and strict host-key options", { skip: !windows }, () => {
  const result = runPowerShell(String.raw`$cmd='ssh.exe -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -L 127.0.0.1:3211:127.0.0.1:3211 -L 127.0.0.1:3212:127.0.0.1:3212 -L 127.0.0.1:3213:127.0.0.1:3213 bthwani-docker';$owner=[pscustomobject]@{Name='ssh.exe';CommandLine=$cmd;ProcessId=20};$listeners=@(3211,3212,3213|ForEach-Object{[pscustomobject]@{LocalPort=$_;LocalAddress='127.0.0.1';OwningProcess=20}});$insecure=[pscustomobject]@{Name='ssh.exe';CommandLine=$cmd.Replace('StrictHostKeyChecking=yes','StrictHostKeyChecking=no');ProcessId=20};$states=@((Get-ForwardState @() @()),(Get-ForwardState @($owner) @()),(Get-ForwardState @($owner) $listeners),(Get-ForwardState @($owner) @($listeners[0])),(Get-ForwardState @($insecure) $listeners),(Get-ForwardState @() $listeners));ConvertTo-Json -InputObject $states -Compress`);
  assert.deepEqual(result, ["missing", "starting", "ready", "starting", "conflict", "conflict"]);
});
