#!/usr/bin/env bash
# Runs OpenTofu for Adventures in GitHub Actions (.github/workflows/settings.yml); the CI twin of tofu.ps1.
#
#   deploy/ci.sh plan    writes settings.tfplan, prints it to the run summary, sets `changes` as a step output
#   deploy/ci.sh apply   applies settings.tfplan exactly as planned
#
# Credentials come from the step's environment, which the workflow fills from `infrastructure` environment
# secrets: CLOUDFLARE_API_TOKEN, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, STATE_PASSPHRASE,
# PORTAINER_API_KEY, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET, DISPATCH_APP_CLIENT_ID,
# DISPATCH_APP_PRIVATE_KEY, TOFU_GITHUB_TOKEN and STACK_SECRETS (the var-file's `secrets` object, as JSON).
# The stack's plain values come from production.tfvars.json, committed beside this script.
set -euo pipefail
cd "$(dirname "$0")"

command=${1:?usage: ci.sh plan|apply}

required=(CLOUDFLARE_API_TOKEN R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY STATE_PASSPHRASE
  PORTAINER_API_KEY CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET DISPATCH_APP_CLIENT_ID
  DISPATCH_APP_PRIVATE_KEY TOFU_GITHUB_TOKEN STACK_SECRETS)
missing=()
for name in "${required[@]}"; do [[ -n "${!name:-}" ]] || missing+=("$name"); done
if ((${#missing[@]})); then
  echo "::error::Set these infrastructure environment secrets first: ${missing[*]}"
  exit 1
fi
[[ -f production.tfvars.json ]] || { echo "::error::deploy/production.tfvars.json is missing."; exit 1; }

# GitHub masks STACK_SECRETS only as one whole string; mask each value inside it too.
jq -e 'type == "object" and all(.[]; type == "string")' <<<"$STACK_SECRETS" >/dev/null ||
  { echo "::error::STACK_SECRETS must be a JSON object of strings."; exit 1; }
while IFS= read -r value; do
  [[ -n "$value" ]] && echo "::add-mask::$value"
done < <(jq -r '.[]' <<<"$STACK_SECRETS")

export AWS_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY
export TF_VAR_state_passphrase=$STATE_PASSPHRASE
export TF_VAR_portainer_api_key=$PORTAINER_API_KEY
export TF_VAR_cf_access_client_id=$CF_ACCESS_CLIENT_ID TF_VAR_cf_access_client_secret=$CF_ACCESS_CLIENT_SECRET
export TF_VAR_dispatch_app_client_id=$DISPATCH_APP_CLIENT_ID
export TF_VAR_dispatch_app_private_key=$DISPATCH_APP_PRIVATE_KEY
export TF_VAR_secrets=$STACK_SECRETS
export GITHUB_TOKEN=$TOFU_GITHUB_TOKEN

# modules/app lives in SubZeroDev.Infra, which is private; git reads it with the same token.
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="url.https://x-access-token:${TOFU_GITHUB_TOKEN}@github.com/.insteadOf"
export GIT_CONFIG_VALUE_0="https://github.com/"

# backend.hcl is Git-ignored; these are the values tofu.ps1 writes.
cat >backend.hcl <<HCL
bucket    = "subzerodev-tofu-state"
key       = "apps/subzerodev-adventures.tfstate"
endpoints = { s3 = "https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" }
HCL
tofu init -input=false -backend-config=backend.hcl

case $command in
  plan)
    set +e
    tofu plan -input=false -var-file=production.tfvars.json -detailed-exitcode -out=settings.tfplan
    code=$?
    set -e
    case $code in
      0) changes=false ;;
      2) changes=true ;;
      *) exit "$code" ;;
    esac
    echo "changes=$changes" >>"${GITHUB_OUTPUT:-/dev/null}"
    {
      echo '## Settings plan'
      echo
      if [[ $changes == true ]]; then
        echo 'Approve the **infrastructure-approval** environment on this run to apply exactly this plan.'
        echo
        echo '```'
        tofu show -no-color settings.tfplan
        echo '```'
      else
        echo 'No changes. Production matches deploy/.'
      fi
    } >>"${GITHUB_STEP_SUMMARY:-/dev/stdout}"
    ;;
  apply)
    tofu apply -input=false settings.tfplan
    ;;
  *)
    echo "usage: ci.sh plan|apply" >&2
    exit 2
    ;;
esac
