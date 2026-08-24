[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$projectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$releaseDir = Join-Path $projectRoot "release"
$stageRoot = Join-Path $releaseDir (".baota-stage-" + [System.Guid]::NewGuid().ToString("N"))
$appDir = Join-Path $stageRoot "webcodex"
$archivePath = Join-Path $releaseDir "webcodex-baota-linux-0.0.1.zip"

New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
New-Item -ItemType Directory -Path $stageRoot | Out-Null

$releaseFull = [System.IO.Path]::GetFullPath($releaseDir).TrimEnd('\', '/')
$stageFull = [System.IO.Path]::GetFullPath($stageRoot)
$expectedPrefix = $releaseFull + [System.IO.Path]::DirectorySeparatorChar
if (-not $stageFull.StartsWith($expectedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Unsafe staging path: $stageFull"
}

try {
    Push-Location $projectRoot
    try {
        $packOutput = npm pack --ignore-scripts --json --pack-destination $stageRoot
        if ($LASTEXITCODE -ne 0) {
            throw "npm pack failed with exit code $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }

    $packResult = $packOutput | ConvertFrom-Json
    if ($packResult.Count -ne 1 -or -not $packResult[0].filename) {
        throw "Could not determine npm package filename."
    }

    $tarball = Join-Path $stageRoot $packResult[0].filename
    & tar -xzf $tarball -C $stageRoot
    if ($LASTEXITCODE -ne 0) {
        throw "Could not extract runtime package."
    }

    $npmPackageDir = Join-Path $stageRoot "package"
    if (-not (Test-Path -LiteralPath $npmPackageDir -PathType Container)) {
        throw "Extracted npm package directory is missing."
    }
    Move-Item -LiteralPath $npmPackageDir -Destination $appDir

    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/package.runtime.json") -Destination (Join-Path $appDir "package.json") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "package-lock.json") -Destination (Join-Path $appDir "package-lock.json") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/ecosystem.config.cjs") -Destination (Join-Path $appDir "ecosystem.config.cjs") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/.env.example") -Destination (Join-Path $appDir ".env.example") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/install.sh") -Destination (Join-Path $appDir "install.sh") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/README_BAOTA.md") -Destination (Join-Path $appDir "README_BAOTA.md") -Force

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    $installerPath = Join-Path $appDir "install.sh"
    $installer = [System.IO.File]::ReadAllText($installerPath).Replace("`r`n", "`n")
    [System.IO.File]::WriteAllText($installerPath, $installer, $utf8NoBom)

    $requiredFiles = @(
        "package.json",
        "package-lock.json",
        "ecosystem.config.cjs",
        ".env.example",
        "install.sh",
        "README_BAOTA.md",
        "src/server/main.js",
        "scratch/asar/webview/index.html"
    )
    foreach ($relativePath in $requiredFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $appDir $relativePath) -PathType Leaf)) {
            throw "Deployment package is missing $relativePath"
        }
    }

    if (Test-Path -LiteralPath $archivePath -PathType Leaf) {
        Remove-Item -LiteralPath $archivePath -Force
    }
    Compress-Archive -LiteralPath $appDir -DestinationPath $archivePath -CompressionLevel Optimal

    $hash = Get-FileHash -LiteralPath $archivePath -Algorithm SHA256
    [PSCustomObject]@{
        Archive = $archivePath
        Size = (Get-Item -LiteralPath $archivePath).Length
        SHA256 = $hash.Hash.ToLowerInvariant()
        PackedFiles = $packResult[0].entryCount
    } | ConvertTo-Json -Compress
}
finally {
    if (Test-Path -LiteralPath $stageFull -PathType Container) {
        $verifiedStage = [System.IO.Path]::GetFullPath($stageFull)
        if (-not $verifiedStage.StartsWith($expectedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to clean unsafe staging path: $verifiedStage"
        }
        Remove-Item -LiteralPath $verifiedStage -Recurse -Force
    }
}
