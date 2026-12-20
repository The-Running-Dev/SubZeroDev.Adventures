#requires -Version 7
<#
.SYNOPSIS
  One-time setup for the Settings workflow, run by .github/workflows/settings-bootstrap.yml, never locally.
.DESCRIPTION
  -Step Environments creates the `infrastructure` and `infrastructure-approval` environments (both admit only
  main; the approval one requires REVIEWER_ID) and copies the Infra dispatch App's key from the `production`
  environment into `infrastructure` as DISPATCH_APP_PRIVATE_KEY.

  -Step Stack reads the running Portainer stack 26, the same source the private var-file was first written
  from (Infra's tools/Export-StackEnv.ps1), and splits it. A name in $PlainNames goes to
  deploy/production.tfvars.json, which is public once committed; every other name, including any this script
  has never seen, goes to the STACK_SECRETS secret. Names OpenTofu or deploys own are skipped. Without
  WRITE=true it only lists the names in each group, so the split can be read before anything is written.
  No value is ever printed; every secret value is masked first.

  GH_TOKEN is a token from the Infra dispatch App. The first plan after this is the check that the copy is
  exact: the stack's env hash must match, so the plan shows no changes.
#>
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('Environments', 'Stack')][string]$Step)
$ErrorActionPreference = 'Stop'
$repo = $env:GITHUB_REPOSITORY

function Get-Required([string]$name) {
  $value = [Environment]::GetEnvironmentVariable($name)
  if (-not $value) { throw "$name is empty. deploy/README.md, 'Moving over (once)', lists what to set." }
  $value
}

function Set-Secret([string]$name, [string]$value) {
  $value | gh secret set $name --env infrastructure --repo $repo
  if ($LASTEXITCODE) { throw "Setting $name failed." }
}

if ($Step -eq 'Environments') {
  $reviewer = [int64](Get-Required 'REVIEWER_ID')
  $key = Get-Required 'APP_PRIVATE_KEY'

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
  Invoke-GitHub PUT 'environments/infrastructure-approval' @{
    deployment_branch_policy = $mainOnly
    prevent_self_review      = $false # the owner pushes and approves
    reviewers                = @(@{ type = 'User'; id = $reviewer })
  }
  Set-MainOnly 'infrastructure-approval'
  Set-Secret 'DISPATCH_APP_PRIVATE_KEY' $key
  "Environments ready: infrastructure (main only) and infrastructure-approval (main only, reviewer $reviewer)." |
    Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append
  'DISPATCH_APP_PRIVATE_KEY copied into infrastructure.' | Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append
  exit 0
}

# Plain settings: these become public. Anything else in the stack is treated as a secret.
$PlainNames = @(
  'ADMIN_SUBJECTS', 'API_URL', 'BACKUP_RETENTION_DAYS', 'CAPTURE_RETENTION_DAYS', 'DISCUSSIONS_CATEGORY',
  'DISCUSSIONS_REPO', 'GITHUB_CLIENT_ID', 'INVITE_REQUESTS_ENABLED', 'INVITE_REQUESTS_OWNER',
  'INVITE_REQUESTS_PROXY_CIDR', 'MAIL_FROM', 'MAIL_SMTP_HOST', 'MAIL_SMTP_PORT', 'MAIL_SMTP_SECURE',
  'MAIL_SMTP_USER', 'OIDC_CLIENT_ID', 'OIDC_ISSUER_URL', 'OIDC_PROVIDER_NAME', 'OIDC_SCOPES', 'PREVIEW_ORIGINS',
  'SESSION_CACHE_LIMIT', 'SITE_URL'
)
# Owned elsewhere: the image (deploys), the tunnel token and the generated ledger password (OpenTofu).
$Skip = @('ADVENTURES_API_IMAGE', 'TUNNEL_TOKEN', 'LEDGER_DB_PASSWORD')

$headers = @{
  'X-API-Key'               = Get-Required 'PORTAINER_API_KEY'
  'CF-Access-Client-Id'     = Get-Required 'CF_ACCESS_CLIENT_ID'
  'CF-Access-Client-Secret' = Get-Required 'CF_ACCESS_CLIENT_SECRET'
}
$stack = Invoke-RestMethod -Headers $headers -Uri 'https://containers.subzerodev.com/api/stacks/26' -TimeoutSec 30
if ($stack.Name -ne 'adventures') { throw "Stack 26 is '$($stack.Name)', not 'adventures'." }

$plain = [ordered]@{}
$secrets = [ordered]@{}
foreach ($e in ($stack.Env | Sort-Object name)) {
  if ($Skip -contains $e.name) { continue }
  if ($PlainNames -contains $e.name -and $e.name -notmatch 'PASSWORD|SECRET|TOKEN|PRIVATE|_KEY$') {
    $plain[$e.name] = [string]$e.value
  } else {
    if ($e.value) { Write-Host "::add-mask::$($e.value)" }
    $secrets[$e.name] = [string]$e.value
  }
}
foreach ($required in 'DB_PASSWORD', 'OIDC_CLIENT_SECRET') {
  if (-not $secrets.Contains($required)) { throw "Stack 26 has no $required." }
}

@(
  "Plain, committed to deploy/production.tfvars.json ($($plain.Count)): $($plain.Keys -join ', ')"
  "Secret, stored as STACK_SECRETS ($($secrets.Count)): $($secrets.Keys -join ', ')"
  "Skipped: $($Skip -join ', ')"
) | Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append

if ($env:WRITE -ne 'true') {
  'Names only; nothing written. Run again with "write" ticked to store them.' |
    Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append
  exit 0
}

Set-Secret 'STACK_SECRETS' ($secrets | ConvertTo-Json -Depth 2 -Compress)
$json = (@{ env = $plain } | ConvertTo-Json -Depth 3) -replace "`r`n", "`n"
Set-Content -LiteralPath (Join-Path $PSScriptRoot 'production.tfvars.json') -Value "$json`n" -Encoding utf8NoBOM -NoNewline
'STACK_SECRETS set; deploy/production.tfvars.json written.' | Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append
