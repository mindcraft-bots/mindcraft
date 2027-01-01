param([Parameter(Mandatory)][string]$ApiJar)
$ErrorActionPreference = 'Stop'
$api = (Resolve-Path -LiteralPath $ApiJar).Path
$out = Join-Path $PSScriptRoot '../../tmp'
$classes = Join-Path $out 'mindcraft-commands-classes'
New-Item -ItemType Directory -Path $classes -Force | Out-Null
javac --release 21 -proc:none -classpath $api -d $classes (Join-Path $PSScriptRoot 'MindcraftCommands.java')
if ($LASTEXITCODE) { throw 'Compilation failed' }
jar --create --file (Join-Path $out 'MindcraftCommands.jar') -C $classes mindcraft -C $PSScriptRoot config.yml -C $PSScriptRoot plugin.yml
if ($LASTEXITCODE) { throw 'Packaging failed' }
