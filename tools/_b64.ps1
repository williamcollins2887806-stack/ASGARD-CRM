param([string]$Path)
$txt = [IO.File]::ReadAllText((Resolve-Path $Path), [Text.Encoding]::UTF8)
$txt = $txt -replace "`r`n", "`n"
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($txt))
