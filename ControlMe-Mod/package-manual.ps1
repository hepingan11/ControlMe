$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'gradle.properties') -Raw -Encoding utf8 | ConvertFrom-StringData
$classes = Join-Path $PSScriptRoot 'build-manual/classes'
$resources = Join-Path $PSScriptRoot 'src/main/resources'
$metadata = Get-Content -LiteralPath (Join-Path $resources 'fabric.mod.json') -Raw -Encoding utf8
$metadata = $metadata.Replace('${version}', $settings.mod_version)
$metadata = $metadata.Replace('${minecraftVersion}', '26.2')
$metadata = $metadata.Replace('${renderingVersion}', '25.3.1')
[IO.File]::WriteAllText((Join-Path $classes 'fabric.mod.json'), $metadata, (New-Object Text.UTF8Encoding($false)))
Copy-Item -LiteralPath (Join-Path $resources 'assets') -Destination $classes -Recurse -Force
Copy-Item -LiteralPath (Join-Path $resources 'controlme.mixins.json') -Destination $classes -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'LICENSE') -Destination (Join-Path $classes 'LICENSE_ControlMe') -Force
$jar = Join-Path $env:APPDATA '.minecraft/runtime/java-runtime-epsilon/bin/jar.exe'
$outputDir = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot 'build/libs'))
$out = Join-Path $outputDir.FullName ("{0}-{1}.jar" -f $settings.archives_base_name, $settings.mod_version)
& $jar cf $out -C $classes .
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Get-Item -LiteralPath $out
