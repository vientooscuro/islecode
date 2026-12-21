import json
from pathlib import Path
import subprocess
import sys
import textwrap
import unittest


def check(source):
    script = Path(__file__).with_name("analyze.py")
    return json.loads(subprocess.check_output([sys.executable, "-I", "-S", str(script)],
                                              input=textwrap.dedent(source).encode()))


class Inspections(unittest.TestCase):
    def test_class_and_method_ranges(self):
        markers = check("""\
            raise RuntimeError()
            class Signed:
                pdf: bytes
                async def 𐐀():
                    pass
                @classmethod
                def make(self): pass
        """)
        self.assertEqual([(m["code"], m["startLineNumber"], m["startColumn"], m["endColumn"]) for m in markers],
                         [("missing-init", 2, 7, 13), ("missing-self", 4, 15, 17), ("missing-cls", 7, 9, 13)])

    def test_generated_and_inherited(self):
        self.assertEqual(check("""
            @dataclass
            class Signed:
                pdf: bytes
            class Derived(Signed):
                pdf: bytes
            class Factory:
                cache: typing.ClassVar[dict]
                @staticmethod
                def build(): pass
                def __init__(self):
                    def inner(): return 1
                    return None
                @property
                def value(self): pass
                @value.setter
                def value(self, v): pass
                @overload
                def read(self, k: int): ...
                def read(self, k): pass
        """), [])

    def test_duplicates_and_init(self):
        markers = check("""
            @dataclasses.dataclass(init=False)
            class Signed:
                pdf: bytes
            class Signed:
                def __init__(self): return 3
                def read(self): pass
                async def read(self): pass
        """)
        self.assertEqual([m["code"] for m in markers],
                         ["missing-init", "duplicate-class", "init-return", "duplicate-method"])

    def test_incomplete_snapshot(self):
        self.assertEqual(check("class Signed:"), [])


if __name__ == "__main__":
    unittest.main()
