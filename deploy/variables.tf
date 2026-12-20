variable "state_passphrase" {
  description = "Encrypts the state and plans stored in R2."
  type        = string
  sensitive   = true
}

variable "r2_account_id" {
  description = "The Cloudflare R2 account that holds the state bucket, to read Platform's identity-provider state."
  type        = string
}

variable "portainer_url" {
  type    = string
  default = "https://containers.subzerodev.com"
}

variable "portainer_api_key" {
  type      = string
  sensitive = true
}

variable "cf_access_client_id" {
  description = "Cloudflare Access service token in front of Portainer."
  type        = string
  sensitive   = true
}

variable "cf_access_client_secret" {
  type      = string
  sensitive = true
}

variable "dispatch_app_client_id" {
  description = "Client ID (Iv...) of the GitHub App with only Actions: read and write on SubZeroDev.Infra; the deploy job mints a token from it to start the Infra deploy workflow."
  type        = string
}

variable "dispatch_app_private_key" {
  description = "That App's whole private key (.pem). tofu.ps1 reads it from the file DISPATCH_APP_KEY_PATH names."
  type        = string
  sensitive   = true
}

variable "initial_image" {
  description = "API image applied when the stack is imported, pinned by digest. Deploys own it afterwards."
  type        = string
  default     = "ghcr.io/the-running-dev/adventures-api@sha256:00e015f32e5a3eece8c8ab46f2631ede1f1463845e5257e6230fe3d7c3be04cf"
}

variable "env" {
  description = "Plain stack values read from the running stack (private var-file)."
  type        = map(string)
}

variable "secrets" {
  description = "Secret stack values read from the running stack (private var-file)."
  type        = map(string)
  sensitive   = true

  validation {
    condition     = alltrue([for k in ["DB_PASSWORD", "OIDC_CLIENT_SECRET"] : contains(keys(var.secrets), k)])
    error_message = "secrets needs DB_PASSWORD (it must match the adventures-db volume) and OIDC_CLIENT_SECRET."
  }
}

# Secrets read from Bitwarden Secrets Manager by read-secret-store.ps1 (the Settings workflow's Secrets Check
# step, or tofu.ps1), for the names .github/secrets.json lists. They win over the same name in `secrets`.
variable "store_secrets" {
  description = "Stack secrets read from Bitwarden Secrets Manager."
  type        = map(string)
  sensitive   = true
  default     = {}
}

# One-hour GitHub App tokens from the Settings workflow, one per owner. Ephemeral, so a saved plan does not
# keep them and the apply job passes its own fresh ones. Unset (tofu.ps1), both providers use GITHUB_TOKEN.
variable "github_token" {
  description = "Token for The-Running-Dev's repositories (this one): its environments, secrets and variables."
  type        = string
  default     = null
  sensitive   = true
  ephemeral   = true
}

variable "infra_github_token" {
  description = "Token for AbsoluteZeroDev/SubZeroDev.Infra: the app record variable."
  type        = string
  default     = null
  sensitive   = true
  ephemeral   = true
}
