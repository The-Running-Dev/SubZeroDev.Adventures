#requires -Version 7
<#
.SYNOPSIS
  One-time move of Adventures' settings deploys into the Settings workflow (.github/workflows/settings.yml).
.DESCRIPTION
  Without -Apply it changes nothing on GitHub. It writes production.tfvars.json beside this script from the
  private var-file's `env` map, for you to review and commit, and lists the secrets it would set. The
  repository is public, so it refuses a name in `env` that looks like a secret.

  With -Apply it also creates the two GitHub environments the workflow uses and sets the `infrastructure`
  secrets, from the same User-scope environment variables tofu.ps1 reads, and the var-file's `secrets` map
  as STACK_SECRETS. The settings GitHub App's credentials are set by SubZeroDev.Automation's
  Initialize-ReleaseApp.ps1 from .github/release-keys.json, not here. Values go to `gh secret set` on standard input and are never
  printed. Re-running it overwrites the secrets with the current values, which is also how to rotate one.

  - infrastructure: holds the secrets, admits only main, no reviewer.
  - infrastructure-approval: holds nothing, admits only main, and requires you (the signed-in gh user) to
    approve before the workflow applies a plan.
.PARAMETER Apply
  Create the environments and set the secrets. Without it, nothing on GitHub changes.
.EXAMPLE
  ./deploy/move-settings-to-ci.ps1
  ./deploy/move-settings-to-ci.ps1 -Apply
#>
[CmdletBinding()]
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$repo = 'The-Running-Dev/SubZeroDev.Adventures'

$varFile = if ($env:ADVENTURES_TFVARS) { $env:ADVENTURES_TFVARS } else { Join-Path $HOME '.subzerodev/adventures.tfvars.json' }
if (-not (Test-Path $varFile)) { throw "Missing $varFile. Write it with scripts/export-stack-env.ps1 (SubZeroDev.Infra)." }
$vars = Get-Content -LiteralPath $varFile -Raw | ConvertFrom-Json -AsHashtable
if (-not $vars.env) { throw "$varFile has no env map." }
if (-not $vars.secrets) { throw "$varFile has no secrets map." }

# The committed file is public. A secret belongs in the var-file's `secrets`, which becomes STACK_SECRETS.
$suspect = $vars.env.Keys | Where-Object { $_ -match 'PASSWORD|SECRET|TOKEN|PRIVATE|_KEY$' }
if ($suspect) { throw "Move these from env to secrets in $varFile first; production.tfvars.json is public: $($suspect -join ', ')" }

$settings = [ordered]@{}
foreach ($name in ($vars.env.Keys | Sort-Object)) { $settings[$name] = [string]$vars.env[$name] }
$json = (@{ env = $settings } | ConvertTo-Json -Depth 3) -replace "`r`n", "`n"
Set-Content -LiteralPath production.tfvars.json -Value $json -Encoding utf8NoBOM -NoNewline
Add-Content -LiteralPath production.tfvars.json -Value "`n" -NoNewline
Write-Host "Wrote deploy/production.tfvars.json with $($settings.Count) settings: $($settings.Keys -join ', ')"
Write-Host 'Review it before committing: the repository is public.'

function Get-Setting([string]$name) {
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if (-not $value) { $value = [Environment]::GetEnvironmentVariable($name, 'Process') }
  $value
}

# Secret name in the `infrastructure` environment => where its value comes from.
$sources = [ordered]@{
  CLOUDFLARE_API_TOKEN     = 'CLOUDFLARE_API_TOKEN'
  R2_ACCOUNT_ID            = 'R2_ACCOUNT_ID'
  R2_ACCESS_KEY_ID         = 'R2_ACCESS_KEY_ID'
  R2_SECRET_ACCESS_KEY     = 'R2_SECRET_ACCESS_KEY'
  STATE_PASSPHRASE         = 'TF_VAR_state_passphrase'
  PORTAINER_API_KEY        = 'TF_VAR_portainer_api_key'
  CF_ACCESS_CLIENT_ID      = 'TF_VAR_cf_access_client_id'
  CF_ACCESS_CLIENT_SECRET  = 'TF_VAR_cf_access_client_secret'
  DISPATCH_APP_CLIENT_ID   = 'TF_VAR_dispatch_app_client_id'
  DISPATCH_APP_PRIVATE_KEY = 'DISPATCH_APP_KEY_PATH'
}
$missing = foreach ($source in $sources.Values) { if (-not (Get-Setting $source)) { $source } }
if ($missing) { throw "Set these User environment variables first: $($missing -join ', ')" }
$keyPath = Get-Setting 'DISPATCH_APP_KEY_PATH'
if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) { throw 'DISPATCH_APP_KEY_PATH does not name a file.' }

Write-Host "Secrets for the infrastructure environment: $(@($sources.Keys) + 'STACK_SECRETS' -join ', ')"
if (-not $Apply) {
  Write-Host 'Nothing changed on GitHub. Run again with -Apply to create the environments and set the secrets.'
  exit 0
}

function Invoke-GitHub([string]$method, [string]$path, $body) {
  $body | ConvertTo-Json -Depth 5 -Compress | gh api -X $method "repos/$repo/$path" --input - | Out-Null
  if ($LASTEXITCODE) { throw "gh api $method $path failed." }
}

function Set-MainOnly([string]$environment) {
  $existing = gh api "repos/$repo/environments/$environment/deployment-branch-policies" --jq '.branch_policies[].name'
  if ($LASTEXITCODE) { throw "Could not read the branch policies of $environment." }
  if ($existing -notcontains 'main') {
    Invoke-GitHub POST "environments/$environment/deployment-branch-policies" @{ name = 'main'; type = 'branch' }
  }
}

$mainOnly = @{ protected_branches = $false; custom_branch_policies = $true }
Invoke-GitHub PUT 'environments/infrastructure' @{ deployment_branch_policy = $mainOnly }
Set-MainOnly 'infrastructure'

$reviewer = gh api user --jq .id
if ($LASTEXITCODE -or -not $reviewer) { throw 'Could not read the signed-in gh user.' }
Invoke-GitHub PUT 'environments/infrastructure-approval' @{
  deployment_branch_policy = $mainOnly
  prevent_self_review      = $false # you push and you approve
  reviewers                = @(@{ type = 'User'; id = [int64]$reviewer })
}
Set-MainOnly 'infrastructure-approval'
Write-Host 'Environments ready: infrastructure (main only), infrastructure-approval (main only, you approve).'

function Set-Secret([string]$name, [string]$value) {
  $value | gh secret set $name --env infrastructure --repo $repo
  if ($LASTEXITCODE) { throw "Setting $name failed." }
}
foreach ($name in $sources.Keys) {
  $value = if ($name -eq 'DISPATCH_APP_PRIVATE_KEY') { Get-Content -LiteralPath $keyPath -Raw } else { Get-Setting $sources[$name] }
  Set-Secret $name $value
}
Set-Secret 'STACK_SECRETS' ($vars.secrets | ConvertTo-Json -Depth 2 -Compress)
Write-Host 'Secrets set. Next: ../SubZeroDev.Automation/Initialize-ReleaseApp.ps1 for the settings App, then commit deploy/production.tfvars.json through a pull request.'
