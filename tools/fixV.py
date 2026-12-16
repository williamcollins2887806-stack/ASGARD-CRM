import re, sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\report_real.py"
s = open(p, encoding="utf-8").read()
s = re.sub(r"""(V\((?:BASE|HARD),\s*['"](?:gnb|zim)['"]\))\s*\[\s*['"]price['"]\s*\]""", r"\1", s)
open(p, "w", encoding="utf-8").write(s)
left = re.findall(r"""V\([^)]*\)\s*\[\s*['"]price['"]\s*\]""", s)
print("осталось:", len(left), left[:3])
