#requires -Version 7
<#
.SYNOPSIS
  Runs OpenTofu for Adventures with credentials taken from your environment.
.DESCRIPTION
  Reads User-scope environment variables, never prints them, and sets them for this process only:
  CLOUDFLARE_API_TOKEN, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, TF_VAR_state_passphrase,
  TF_VAR_portainer_api_key, TF_VAR_cf_access_client_id, TF_VAR_cf_access_client_secret and
  TF_VAR_dispatch_app_client_id and DISPATCH_APP_KEY_PATH (the dispatch GitHub App's .pem, read
  into TF_VAR_dispatch_app_private_key). GITHUB_TOKEN falls back to `gh auth token`.
  BWS_ACCESS_TOKEN, a Bitwarden machine account token that can read the repository's project, reads the
  secrets .github/secrets.json lists (read-secret-store.ps1, which needs `bws` on PATH) into
  TF_VAR_store_secrets, as the Settings workflow does.
  The stack's other secrets come from a private var-file outside the repository:
  $HOME\.subzerodev\adventures.tfvars.json, or the path in ADVENTURES_TFVARS. Write it with
  scripts/export-stack-env.ps1 from the SubZeroDev.Infra repository. Its plain values (`env`) come from
  production.tfvars.json beside this script once that file exists, which is what the Settings workflow
  applies too; the var-file's own `env`, if any, is then ignored. This script is the local fallback for
  that workflow (deploy/README.md, "Settings changes from CI").
.EXAMPLE
  ./deploy/tofu.ps1 plan
  ./deploy/tofu.ps1 apply
#>
[CmdletBinding()]
param([Parameter(ValueFromRemainingArguments)][string[]]$TofuArguments)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$required = 'CLOUDFLARE_API_TOKEN', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'TF_VAR_state_passphrase', 'TF_VAR_portainer_api_key', 'TF_VAR_cf_access_client_id',
  'TF_VAR_cf_access_client_secret', 'TF_VAR_dispatch_app_client_id', 'DISPATCH_APP_KEY_PATH', 'BWS_ACCESS_TOKEN'
$missing = foreach ($name in $required) {
  # The saved User value wins: a terminal opened before it changed still holds the old one.
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if (-not $value) { $value = [Environment]::GetEnvironmentVariable($name, 'Process') }
  if ($value) { Set-Item "env:$name" $value } else { $name }
}
if (-not $env:GITHUB_TOKEN) { $env:GITHUB_TOKEN = (gh auth token) }
if ($missing) { throw "Set these environment variables first: $($missing -join ', ')" }
if ($required -contains 'DISPATCH_APP_KEY_PATH') {
  if (-not (Test-Path -LiteralPath $env:DISPATCH_APP_KEY_PATH -PathType Leaf)) { throw 'DISPATCH_APP_KEY_PATH does not name a file.' }
  $env:TF_VAR_dispatch_app_private_key = Get-Content -LiteralPath $env:DISPATCH_APP_KEY_PATH -Raw
}

$varFile = if ($env:ADVENTURES_TFVARS) { $env:ADVENTURES_TFVARS } else { Join-Path $HOME '.subzerodev/adventures.tfvars.json' }
if (-not (Test-Path $varFile)) { throw "Missing $varFile. Write it with scripts/export-stack-env.ps1 (SubZeroDev.Infra)." }

$env:TF_VAR_r2_account_id = $env:R2_ACCOUNT_ID
# A plan without the Bitwarden secrets would remove them from the stack, so a missing token is an error.
$withVars = $TofuArguments -and $TofuArguments[0] -in 'plan', 'apply', 'destroy', 'import', 'refresh', 'console'
if ($withVars) { $env:TF_VAR_store_secrets = & (Join-Path $PSScriptRoot 'read-secret-store.ps1') }
$env:AWS_ACCESS_KEY_ID = $env:R2_ACCESS_KEY_ID
$env:AWS_SECRET_ACCESS_KEY = $env:R2_SECRET_ACCESS_KEY
if (-not (Test-Path backend.hcl)) {
  Set-Content backend.hcl -Encoding utf8 -Value @(
    'bucket    = "subzerodev-tofu-state"'
    'key       = "apps/subzerodev-adventures.tfstate"'
    "endpoints = { s3 = `"https://$($env:R2_ACCOUNT_ID).r2.cloudflarestorage.com`" }")
}
if (-not (Test-Path (Join-Path .terraform 'terraform.tfstate'))) { tofu init '-backend-config=backend.hcl' | Out-Host }

# -var-file applies to the commands that take variables, not to init, state or output. A later -var-file wins
# per variable, so the committed `env` replaces the private file's whole `env` map.
$varFiles = @("-var-file=$varFile")
if (Test-Path production.tfvars.json) { $varFiles += '-var-file=production.tfvars.json' }
if ($withVars) { tofu $TofuArguments[0] @varFiles @($TofuArguments | Select-Object -Skip 1) } else { tofu @TofuArguments }
exit $LASTEXITCODE
