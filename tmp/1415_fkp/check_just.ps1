$ErrorActionPreference = 'Stop'
$excel = New-Object -ComObject Excel.Application
$excel.Visible = $false
$excel.DisplayAlerts = $false
$wb = $excel.Workbooks.Open('C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_ФИНАЛ.xlsx')
$wb.Application.CalculateFullRebuild()
$ws = $wb.Worksheets.Item('Обоснование НР и рентабельности')
foreach ($r in 20..36) {
    $a = $ws.Cells.Item($r,2).Value2
    $d = $ws.Cells.Item($r,4).Value2
    if ($a -or $d) { Write-Output ("$r | $a | $d") }
}
$wb.Save()
$wb.Close($true)
$excel.Quit()
[System.Runtime.Interopservices.Marshal]::ReleaseComObject($excel) | Out-Null
