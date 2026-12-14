# Deploys ONLY the MCP server Cloud Functions ("mcp" and its cost kill switch "budgetGuard").
# Firebase Hosting is never touched. Deploying also switches "mcp" back on if budgetGuard turned it off.
# Usage:  powershell -ExecutionPolicy Bypass -File ./deploy-mcp.ps1
param([switch]$BuildOnly)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# This network has no working IPv6 and IPv4 connections to Google take ~1s, which is longer than
# Node 22's 250ms "try IPv6 and IPv4" race allows, so Google API calls time out. Use IPv4 only (this script only).
$env:NODE_OPTIONS = '--no-network-family-autoselection --dns-result-order=ipv4first'

Write-Host 'Building MCP function...'
npm --prefix functions ci
if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit code $LASTEXITCODE)" }
npm --prefix functions run build
if ($LASTEXITCODE -ne 0) { throw "Function build failed (exit code $LASTEXITCODE)" }

if ($BuildOnly) {
    Write-Host 'Function build ready in functions/lib.'
    return
}

Write-Host 'Deploying MCP function to Firebase (jonkerbudget)...'
pnpm exec firebase deploy --only functions:mcp,functions:budgetGuard --project jonkerbudget --non-interactive
if ($LASTEXITCODE -ne 0) { throw "Firebase deploy failed (exit code $LASTEXITCODE)" }

Write-Host ''
Write-Host 'Done. Connector URL for Claude: <function URL>/mcp  (use the run.app URL, not cloudfunctions.net)'
