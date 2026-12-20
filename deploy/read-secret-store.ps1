#requires -Version 7
<#
.SYNOPSIS
  Reads the stack's secrets from Bitwarden Secrets Manager for OpenTofu, as `store_secrets`.
.DESCRIPTION
  .github/secrets.json lists the secrets this repository needs and names the Bitwarden project that holds
  them, under its Store.Prefix (ADVENTURES_), since every app shares the project. This reads the ones whose
  Target is Stack (the default) with `bws` and the machine account token in
  BWS_ACCESS_TOKEN, and fails, naming each one and where its value comes from, when a required one is
  missing. A secret the store does not hold is left out, so `STACK_SECRETS` still supplies it.

  -GitHub is the Settings workflow's form: it masks every value, writes the report (names only) to the job
  summary and sets TF_VAR_store_secrets for the steps after it. Without it, it returns the JSON, which
  tofu.ps1 sets as TF_VAR_store_secrets. No value is ever printed.

  The manifest's full checks, and setting the token, are SubZeroDev.Automation's Sync-RepositorySecrets.ps1
  (its docs/repository-secrets.md).
#>
[CmdletBinding()]
param([switch]$GitHub)
$ErrorActionPreference = 'Stop'

$manifestPath = Join-Path $PSScriptRoot '..' '.github' 'secrets.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
if ($manifest.SchemaVersion -ne 1) { throw '.github/secrets.json needs "SchemaVersion": 1.' }
$project = $manifest.Store.Project
$prefix = $manifest.Store.Prefix ?? ''
$entries = @($manifest.Secrets | Where-Object { ($_.Target ?? 'Stack') -eq 'Stack' })
if (-not $env:BWS_ACCESS_TOKEN) {
  throw "BWS_ACCESS_TOKEN is empty. Store the token of the Bitwarden machine account for '$project' with SubZeroDev.Automation's Sync-RepositorySecrets.ps1 -SetToken (deploy/README.md, 'Secrets in Bitwarden')."
}
if ($manifest.Store.ServerUrl) { $env:BWS_SERVER_URL = $manifest.Store.ServerUrl.TrimEnd('/') }

# The token reaches bws through its environment. bws's error output is dropped: only its exit code matters.
function Invoke-Bws([string[]]$Arguments) {
  $output = & bws @Arguments --output json --color no 2> $null
  if ($LASTEXITCODE) { throw "bws $($Arguments[0..1] -join ' ') failed (exit $LASTEXITCODE). Check BWS_ACCESS_TOKEN, and that its machine account can read '$project'." }
  @(($output -join "`n") | ConvertFrom-Json -AsHashtable -NoEnumerate | ForEach-Object { $_ })
}

$projects = @(Invoke-Bws 'project', 'list')
$matching = @($projects | Where-Object { $_.name -ceq $project })
if ($matching.Count -ne 1) {
  # Project names are not secret; listing them shows a misspelling or a machine account without access.
  $visible = @($projects | ForEach-Object { $_.name } | Sort-Object)
  throw "The token sees $($matching.Count) Bitwarden projects named '$project'; it needs exactly one. It sees: $(if ($visible) { $visible -join ', ' } else { 'none, so give its machine account access to the project' })."
}
$stored = @{}
foreach ($secret in Invoke-Bws 'secret', 'list', $matching[0].id) {
  if ($GitHub -and $secret.value) {
    foreach ($line in ([string]$secret.value -split "`r?`n" | Where-Object { $_.Trim() })) { Write-Host "::add-mask::$line" }
  }
  # The project is shared: only this repository's prefix is read, and every value is still masked above.
  $key = [string]$secret.key
  if (-not $key.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
  $stored[$key.Substring($prefix.Length)] = [string]$secret.value
}

$values = [ordered]@{}
$report = @('| Secret | Required | In Bitwarden |', '| --- | --- | --- |')
$missing = @()
foreach ($entry in $entries) {
  $required = $entry.Required ?? $true
  $present = $stored.ContainsKey($entry.Name)
  if ($present) { $values[$entry.Name] = $stored[$entry.Name] }
  elseif ($required) { $missing += "$prefix$($entry.Name)$(if ($entry.Origin) { " ($($entry.Origin))" })" }
  $report += "| ``$prefix$($entry.Name)`` | $(if ($required) { 'yes' } else { 'no' }) | $(if ($present) { 'yes' } else { 'no' }) |"
}
$report = @('### Secrets Check', '', "Bitwarden project ``$project``, names only.", '') + $report
if ($GitHub) { $report | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY } else { $report | Write-Host }
if ($missing) { throw "Add these to the Bitwarden project '$project': $($missing -join '; ')" }

$json = $values | ConvertTo-Json -Compress -Depth 2
if (-not $values.Count) { $json = '{}' }
if (-not $GitHub) { return $json }
$delimiter = "STORE_SECRETS_$([guid]::NewGuid().ToString('N'))"
"TF_VAR_store_secrets<<$delimiter", $json, $delimiter | Add-Content -LiteralPath $env:GITHUB_ENV
