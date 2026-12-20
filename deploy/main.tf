# Adopts the existing Adventures stack (Portainer stack 26) into OpenTofu through modules/app of
# SubZeroDev.Infra: Cloudflare tunnel and DNS for adventures-api, the Portainer Git stack and the GitHub
# `production` environment. Run through deploy/tofu.ps1; see deploy/README.md.
terraform {
  required_version = ">= 1.10"

  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "5.28.1" }
    portainer  = { source = "portainer/portainer", version = "2.2.0" }
    github     = { source = "integrations/github", version = "6.13.0" }
    random     = { source = "hashicorp/random", version = "3.9.1" }
    http       = { source = "hashicorp/http", version = "3.6.3" }
  }

  # Bucket, key and endpoint come from backend.hcl (Git-ignored); R2 keys from AWS_ACCESS_KEY_ID and
  # AWS_SECRET_ACCESS_KEY, which tofu.ps1 maps from the R2_* variables.
  backend "s3" {
    region                      = "auto"
    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }

  encryption {
    key_provider "pbkdf2" "main" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "main" {
      keys = key_provider.pbkdf2.main
    }
    state {
      method   = method.aes_gcm.main
      enforced = true
    }
    plan {
      method   = method.aes_gcm.main
      enforced = true
    }
    # Platform's identity-provider state is encrypted with the same passphrase; reading its outputs needs it.
    remote_state_data_sources {
      default {
        method = method.aes_gcm.main
      }
    }
  }
}

# Platform's identity-provider root (SubZeroDev.Platform, deploy/identity-provider), read for its outputs. Same
# bucket and R2 keys as this root's own state. Apply Platform first: its `invite_api_secret` output must exist.
data "terraform_remote_state" "identity" {
  backend = "s3"
  config = {
    bucket                      = "subzerodev-tofu-state"
    key                         = "apps/subzerodev-platform-identity-provider.tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://${var.r2_account_id}.r2.cloudflarestorage.com" }
    use_path_style              = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}

provider "cloudflare" {} # CLOUDFLARE_API_TOKEN

provider "github" {
  owner = "The-Running-Dev"
  token = var.github_token # null: GITHUB_TOKEN
}

# SubZeroDev.Infra has another owner, so the app record is written through this provider, not the module's.
provider "github" {
  alias = "infra"
  owner = "AbsoluteZeroDev"
  token = var.infra_github_token # null: GITHUB_TOKEN
}

provider "portainer" {
  endpoint = var.portainer_url
  api_key  = var.portainer_api_key
  custom_headers = {
    "CF-Access-Client-Id"     = var.cf_access_client_id
    "CF-Access-Client-Secret" = var.cf_access_client_secret
  }
}

module "app" {
  source = "git::https://github.com/The-Running-Dev/SubZeroDev.Infra.git//modules/app?ref=v2.8.0"

  # Keep compose_files fixed: the Portainer provider replaces the whole stack (every container, the tunnel
  # connector and Postgres with it) when its additional files change.
  name          = "adventures" # The existing Portainer stack name; the compose project (volume names) is set by `name:` in docker-compose.yml
  repository    = "The-Running-Dev/SubZeroDev.Adventures"
  compose_files = ["docker-compose.yml", "compose.tunnel.yaml"]

  # Both hosts go through the tunnel. `adventures` is the frontend container (nginx, frontend/default.conf),
  # whose record was a CNAME to GitHub Pages until the VPS cutover and is adopted by the import below.
  # Rollback: drop the `adventures` route and its import, `tofu state rm` the record, point the CNAME back at
  # the-running-dev.github.io and clear the FRONTEND_HOST repository variable; see deploy/README.md, "The frontend".
  #
  # The API route points at Platform's edge (the `adventures-edge` stack, PassThrough mode), which forwards to
  # adventures-api:8787. compose.tunnel.yaml attaches cloudflared to the edge's network at the address the
  # edge trusts; `adventures-edge-ingress` resolves on that network only. Rollback: set the route back to
  # "http://adventures-api:8787" and apply; see deploy/README.md, "Platform's edge".
  routes = {
    adventures-api = "http://adventures-edge-ingress:8080"
    adventures     = "http://adventures-web:8080"
  }
  # The deploy health check polls the API. Without this the module picks the first route key in sort
  # order, which became the frontend once it joined the tunnel.
  public_route = "adventures-api"

  image = {
    variable = "ADVENTURES_API_IMAGE"
    initial  = var.initial_image # applied once at import; deploys own the image afterwards
  }

  # Names and values come from the private var-file that tofu.ps1 loads (scripts/export-stack-env.ps1 in the
  # Infra repository writes it from the running stack): GITHUB_CLIENT_ID, OIDC_*, ADMIN_SUBJECTS,
  # DISCUSSIONS_*, BACKUP_RETENTION_DAYS ...
  env = var.env

  # INVITE_REQUESTS_NOTIFY_EMAIL and INVITE_REQUESTS_DISCORD_WEBHOOK come in through `optional_secrets`: each is its
  # own `infrastructure` secret (settings.yml), so adding one never means rewriting STACK_SECRETS.
  # DB_PASSWORD (must stay what the adventures-db volume holds), GITHUB_CLIENT_SECRET, OIDC_CLIENT_SECRET,
  # DISCUSSIONS_TOKEN, CONTENT_REFRESH_SECRET. PLATFORM_INVITES_SECRET is not among them: it is Platform's
  # `invite_api_secret`, read from its state so nobody copies it by hand, and it wins over a copy in the var-file.
  secrets = merge(var.secrets, { for name, value in var.optional_secrets : name => value if value != "" }, {
    PLATFORM_INVITES_SECRET = data.terraform_remote_state.identity.outputs.invite_api_secret
  })

  # The deletion ledger's database password, created once. adventures-ledger starts empty with it.
  generated     = ["LEDGER_DB_PASSWORD"]
  health_path   = "/readyz"
  portainer_url = var.portainer_url
  portainer_credentials = {
    api_key              = var.portainer_api_key
    access_client_id     = var.cf_access_client_id
    access_client_secret = var.cf_access_client_secret
  }
  # The deploy job mints a short-lived token from this GitHub App (Actions write on Infra only) to start the
  # Infra deploy workflow; stored as INFRA_DISPATCH_APP_CLIENT_ID and INFRA_DISPATCH_APP_KEY.
  dispatch_app_client_id   = var.dispatch_app_client_id
  dispatch_app_private_key = var.dispatch_app_private_key
  git_credentials          = null # the repository is public
  registry_ids             = [1]  # the shared ghcr.io registry

  write_app_record = false # written below, through github.infra
}

# The record Infra's deploy workflow validates every dispatch against.
resource "github_actions_environment_variable" "app" {
  provider      = github.infra
  repository    = split("/", module.app.app_record.repository)[1]
  environment   = module.app.app_record.environment
  variable_name = module.app.app_record.variable_name
  value         = module.app.app_record.value
}

moved {
  from = module.app.github_actions_environment_variable.app[0]
  to   = github_actions_environment_variable.app
}

# Adopt what already exists, so nothing is recreated.
import {
  to = module.app.cloudflare_dns_record.route["adventures-api"]
  id = "e958380ca90211dfa0fc68c5c2df277f/3e88076223863a1e455fc166533c33df"
}

# The frontend's record predates this root (it pointed at GitHub Pages); adopted, then repointed at the tunnel.
import {
  to = module.app.cloudflare_dns_record.route["adventures"]
  id = "e958380ca90211dfa0fc68c5c2df277f/b7e4c580d9e5906ba626bd3b294bcd98"
}

output "public_url" {
  value = "https://adventures-api.subzerodev.com"
}

import {
  to = module.app.github_actions_variable.deploy_enabled[0]
  id = "SubZeroDev.Adventures:DEPLOY_ENABLED"
}
