$ErrorActionPreference = 'Stop'
$path = 'C:\Users\Nikita-ASGARD\ASGARD-CRM\tmp\1415_fkp\out\1415_Форма_8_ФКП_исправленная.xlsx'
$excel = New-Object -ComObject Excel.Application
$excel.Visible = $false
$excel.DisplayAlerts = $false
$wb = $excel.Workbooks.Open($path)
$wb.Application.CalculateFullRebuild()
$wb.Save()
$ws = $wb.Worksheets.Item('Арктическая - бур. манифольд')
Write-Output ('M31=' + $ws.Range('M31').Value2 + ' M32=' + $ws.Range('M32').Value2 + ' M33=' + $ws.Range('M33').Value2)
for ($r = 12; $r -le 29; $r++) {
    Write-Output ("$r F=" + $ws.Cells.Item($r,6).Value2 + " G=" + $ws.Cells.Item($r,7).Value2 + " J=" + $ws.Cells.Item($r,10).Value2 + " K=" + $ws.Cells.Item($r,11).Value2 + " L=" + $ws.Cells.Item($r,12).Value2 + " M=" + $ws.Cells.Item($r,13).Value2)
}
foreach ($n in @('Прил. 1','Прил. 2','Прил. 3','Прил. 4.1','Прил. 4.2','Прил. 4.3','Прил. 4.4','Прил. 4.5','Прил. 5','Прил.6','Прил. 7','Прил. 8')) {
    $w = $wb.Worksheets.Item($n)
    if ($n -eq 'Прил. 3' -or $n -eq 'Прил. 7') {
        Write-Output ("$n D21=" + $w.Range('D21').Value2 + " D13=" + $w.Range('D13').Value2 + " D16=" + $w.Range('D16').Value2 + " D18=" + $w.Range('D18').Value2 + " D20=" + $w.Range('D20').Value2)
    } else {
        Write-Output ("$n D23=" + $w.Range('D23').Value2 + " D13=" + $w.Range('D13').Value2 + " D15=" + $w.Range('D15').Value2 + " D16=" + $w.Range('D16').Value2 + " D17=" + $w.Range('D17').Value2 + " D18=" + $w.Range('D18').Value2 + " D20=" + $w.Range('D20').Value2 + " D22=" + $w.Range('D22').Value2)
    }
}
$wb.Close($true)
$excel.Quit()
[System.Runtime.Interopservices.Marshal]::ReleaseComObject($excel) | Out-Null
