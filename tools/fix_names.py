import re, sys
sys.stdout.reconfigure(encoding="utf-8")
p = r"C:\Users\Nikita-ASGARD\ASGARD-CRM\tools\report_marza.py"
s = open(p, encoding="utf-8").read()
s = s.replace(
    'P = json.load(open(os.path.join(HERE, "_podkluch.json"), encoding="utf-8"))',
    'PD = json.load(open(os.path.join(HERE, "_podkluch.json"), encoding="utf-8"))')
s = re.sub(r'\bP\[(["\'"])', r'PD[\1', s)
open(p, "w", encoding="utf-8").write(s)
print("PD[ вхождений:", s.count("PD["))
print("осталось P[ :", len(re.findall(r'(?<![A-Za-z_])P\[', s)))
