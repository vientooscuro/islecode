//! The languages of Code Style in the Islands settings, each with the code its page previews. A tab is one indent.

pub struct Language {
    pub id: &'static str,
    pub label: &'static str,
    pub sample: &'static str,
}

const fn language(id: &'static str, label: &'static str, sample: &'static str) -> Language {
    Language { id, label, sample }
}

pub const LANGUAGES: &[Language] = &[
    language("c", "C", "#include <stdio.h>\n\n/* The largest of three. */\nstatic int largest(int a, int b, int c) {\n\tint result = a;\n\tif (b > result) {\n\t\tresult = b;\n\t}\n\treturn c > result ? c : result;\n}\n\nint main(void) {\n\tfor (int i = 0; i < 5; i++) {\n\t\tprintf(\"%d\\n\", largest(i, 3, 7 - i));\n\t}\n\treturn 0;\n}"),
    language("csharp", "C#", "using System;\n\nnamespace Geometry\n{\n\tpublic class Circle\n\t{\n\t\tpublic double Radius { get; init; }\n\n\t\t// The area of the circle.\n\t\tpublic double Area()\n\t\t{\n\t\t\tif (Radius <= 0)\n\t\t\t{\n\t\t\t\tthrow new ArgumentException(\"Radius\");\n\t\t\t}\n\t\t\treturn Math.PI * Radius * Radius;\n\t\t}\n\t}\n}"),
    language("cpp", "C++", "#include <vector>\n\ntemplate <typename T>\nclass Stack {\npublic:\n\tvoid push(const T& value) {\n\t\titems.push_back(value);\n\t}\n\n\tT pop() {\n\t\tif (items.empty()) {\n\t\t\tthrow \"empty\"; // nothing to pop\n\t\t}\n\t\tT last = items.back();\n\t\titems.pop_back();\n\t\treturn last;\n\t}\n\nprivate:\n\tstd::vector<T> items;\n};"),
    language("css", "CSS", "/* The card of a product */\n.card {\n\tdisplay: flex;\n\tpadding: 12px 16px;\n\tborder-radius: 8px;\n\tcolor: #1e1f22;\n}\n\n.card > .title:hover {\n\tcolor: var(--accent, #3574f0);\n}\n\n@media (max-width: 600px) {\n\t.card {\n\t\tflex-direction: column;\n\t}\n}"),
    language("go", "Go", "package main\n\nimport \"fmt\"\n\n// Point is a place on the plane.\ntype Point struct {\n\tX, Y int\n}\n\nfunc (p Point) Add(q Point) Point {\n\treturn Point{p.X + q.X, p.Y + q.Y}\n}\n\nfunc main() {\n\tfor i := 0; i < 3; i++ {\n\t\tif sum := (Point{i, 1}).Add(Point{2, 3}); sum.X > 2 {\n\t\t\tfmt.Println(sum)\n\t\t}\n\t}\n}"),
    language("html", "HTML", "<!DOCTYPE html>\n<html lang=\"en\">\n\t<head>\n\t\t<title>Sample</title>\n\t</head>\n\t<body>\n\t\t<!-- The main content -->\n\t\t<main class=\"page\">\n\t\t\t<h1>Hello</h1>\n\t\t\t<a href=\"#more\">Read more</a>\n\t\t</main>\n\t</body>\n</html>"),
    language("java", "Java", "public class Foo {\n\tpublic int[] X = new int[]{1, 3, 5, 7, 9, 11};\n\n\tpublic void foo(boolean a, int x, int y, int z) {\n\t\tdo {\n\t\t\ttry {\n\t\t\t\tif (x > 0) {\n\t\t\t\t\tint someVariable = a ? x : y;\n\t\t\t\t} else if (x < 0) {\n\t\t\t\t\tint someVariable = (y + z);\n\t\t\t\t} else {\n\t\t\t\t\tfor (int i = 0; i < 5; i++) doSomething(i);\n\t\t\t\t}\n\t\t\t} catch (Exception e) {\n\t\t\t\tprocessException(e.getMessage(), x + y, z, a);\n\t\t\t}\n\t\t} while (true);\n\t}\n}"),
    language("javascript", "JavaScript", "import { readFile } from 'node:fs/promises';\n\n// Counts the words of a file.\nexport async function countWords(path, options = {}) {\n\tconst text = await readFile(path, 'utf8');\n\tconst counts = new Map();\n\tfor (const word of text.split(/\\s+/)) {\n\t\tif (word.length >= (options.min ?? 1)) {\n\t\t\tcounts.set(word, (counts.get(word) || 0) + 1);\n\t\t}\n\t}\n\treturn counts;\n}"),
    language("json", "JSON", "{\n\t\"name\": \"sample\",\n\t\"version\": \"1.0.0\",\n\t\"private\": true,\n\t\"scripts\": {\n\t\t\"build\": \"tsc -p .\",\n\t\t\"test\": \"node --test\"\n\t},\n\t\"ports\": [\n\t\t8080,\n\t\t8443\n\t]\n}"),
    language("kotlin", "Kotlin", "data class User(val name: String, val age: Int)\n\n// The names of the adults.\nfun adults(users: List<User>): List<String> {\n\treturn users\n\t\t.filter { it.age >= 18 }\n\t\t.map { it.name }\n}\n\nfun main() {\n\tval users = listOf(User(\"Ann\", 31), User(\"Bob\", 12))\n\tfor (name in adults(users)) {\n\t\tprintln(\"Hello, $name\")\n\t}\n}"),
    language("markdown", "Markdown", "# Sample\n\nSome *emphasized* and **strong** text with a [link](https://example.com).\n\n- The first item\n\t- A nested item\n- The second item\n\n> A quote\n\n```js\nconst answer = 42;\n```"),
    language("php", "PHP", "<?php\n\nnamespace App;\n\n// A greeting in a language.\nclass Greeter\n{\n\tprivate string $name = 'World';\n\n\tpublic function greet(int $times = 1): string\n\t{\n\t\t$result = '';\n\t\tfor ($i = 0; $i < $times; $i++) {\n\t\t\t$result .= \"Hello, {$this->name}\\n\";\n\t\t}\n\t\treturn $result;\n\t}\n}"),
    language("python", "Python", "from dataclasses import dataclass\n\n\n@dataclass\nclass Account:\n\t\"\"\"A bank account.\"\"\"\n\n\towner: str\n\tbalance: float = 0.0\n\n\tdef withdraw(self, amount: float) -> bool:\n\t\t# Only what the account holds\n\t\tif amount > self.balance:\n\t\t\treturn False\n\t\tself.balance -= amount\n\t\treturn True\n\n\nfor account in [Account(\"Ann\", 10), Account(\"Bob\")]:\n\tprint(f\"{account.owner}: {account.withdraw(5)}\")"),
    language("ruby", "Ruby", "# A queue of jobs\nclass Queue\n\tattr_reader :jobs\n\n\tdef initialize(limit: 10)\n\t\t@limit = limit\n\t\t@jobs = []\n\tend\n\n\tdef push(job)\n\t\tif @jobs.size >= @limit\n\t\t\traise \"The queue is full: #{@limit}\"\n\t\tend\n\t\t@jobs << job\n\tend\nend"),
    language("rust", "Rust", "use std::collections::HashMap;\n\n/// Counts the words of a text.\npub fn count_words(text: &str) -> HashMap<&str, usize> {\n\tlet mut counts = HashMap::new();\n\tfor word in text.split_whitespace() {\n\t\tif word.len() > 1 {\n\t\t\t*counts.entry(word).or_insert(0) += 1;\n\t\t}\n\t}\n\tcounts\n}\n\nfn main() {\n\tprintln!(\"{:?}\", count_words(\"to be or not to be\"));\n}"),
    language("shellscript", "Shell Script", "#!/bin/bash\nset -euo pipefail\n\n# Archives each folder\nfor folder in \"$@\"; do\n\tif [[ -d \"$folder\" ]]; then\n\t\ttar -czf \"${folder}.tar.gz\" \"$folder\"\n\telse\n\t\techo \"No folder: $folder\" >&2\n\t\texit 1\n\tfi\ndone"),
    language("sql", "SQL", "-- The best customers of a year\nSELECT\n\tc.name,\n\tSUM(o.total) AS total\nFROM customers c\n\tJOIN orders o ON o.customer_id = c.id\nWHERE\n\to.created_at >= '2026-01-01'\n\tAND o.status <> 'cancelled'\nGROUP BY c.name\nHAVING SUM(o.total) > 1000\nORDER BY total DESC;"),
    language("swift", "Swift", "import Foundation\n\n/// A cache of values by key.\nfinal class Cache<Key: Hashable, Value> {\n\tprivate var values: [Key: Value] = [:]\n\n\tfunc value(for key: Key, make: () -> Value) -> Value {\n\t\tif let value = values[key] {\n\t\t\treturn value\n\t\t}\n\t\tlet value = make()\n\t\tvalues[key] = value\n\t\treturn value\n\t}\n}\n\nprint(Cache<String, Int>().value(for: \"answer\") { 42 })"),
    language("typescript", "TypeScript", "interface Shape {\n\treadonly name: string;\n\tarea(): number;\n}\n\n// A square of a side.\nexport class Square implements Shape {\n\treadonly name = 'square';\n\n\tconstructor(private readonly side: number) {\n\t\tif (side <= 0) {\n\t\t\tthrow new Error(`Wrong side: ${side}`);\n\t\t}\n\t}\n\n\tarea(): number {\n\t\treturn this.side ** 2;\n\t}\n}"),
    language("xml", "XML", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!-- The books of a library -->\n<library>\n\t<book id=\"1\" available=\"true\">\n\t\t<title>Refactoring</title>\n\t\t<year>1999</year>\n\t</book>\n\t<book id=\"2\"/>\n</library>"),
    language("yaml", "YAML", "# The services of the app\nservices:\n\tweb:\n\t\timage: \"app:latest\"\n\t\tports:\n\t\t\t- 8080:80\n\t\trestart: always\n\tdatabase:\n\t\timage: postgres\n\t\treplicas: 2"),
];

/// The code of the general page and of a language without a sample.
pub const GENERAL: &str = "typescript";

/// What the Font page shows, with the characters a font can make hard to tell apart.
pub const FONT_SAMPLE: &str = "// The quick brown fox jumps over the lazy dog\nfunction greet(name: string, times = 1): string {\n\tif (times <= 0 || name === '') {\n\t\treturn 'nobody';\n\t}\n\treturn `Hello, ${name}! `.repeat(times);\n}\n\nconst next = (value: number) => value >= 10 ? value - 1 : value + 1;\n\n0O 1Il| {} [] () <> != == === -> => <= >= && ||\nABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789\nСъешь ещё этих мягких французских булок";

pub fn sample(language: &str) -> &'static str {
    LANGUAGES.iter().find(|entry| entry.id == language).map_or("", |entry| entry.sample)
}
