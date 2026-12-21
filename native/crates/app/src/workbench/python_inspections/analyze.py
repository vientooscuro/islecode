"""Inspect a UTF-8 editor snapshot without importing the edited module."""

import ast
import json
import re
import sys


METHOD = (ast.FunctionDef, ast.AsyncFunctionDef)


def name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Subscript):
        return name(node.value)
    if isinstance(node, ast.Call):
        return name(node.func)
    return ""


def needs_init(cls, dataclasses):
    if cls.keywords or any(name(base) != "object" for base in cls.bases):
        return False
    for decorator in cls.decorator_list:
        # Unknown class decorators may also synthesize constructors.
        if name(decorator) not in dataclasses or not isinstance(decorator, ast.Call):
            return False
        if not any(k.arg == "init" and isinstance(k.value, ast.Constant) and k.value.value is False
                   for k in decorator.keywords):
            return False
    fields = False
    for item in cls.body:
        if isinstance(item, METHOD) and item.name in ("__init__", "__new__"):
            return False
        if isinstance(item, ast.Assign) and any(name(t) == "__init__" for t in item.targets):
            return False
        if isinstance(item, ast.AnnAssign) and item.value is None and isinstance(item.target, ast.Name):
            if name(item.annotation) != "ClassVar" and not item.target.id.startswith("__"):
                fields = True
    return fields


def returns_value(method):
    pending = list(method.body)
    while pending:
        node = pending.pop()
        if isinstance(node, ast.Return) and node.value is not None:
            if not isinstance(node.value, ast.Constant) or node.value.value is not None:
                return True
        if not isinstance(node, (*METHOD, ast.ClassDef, ast.Lambda)):
            pending.extend(ast.iter_child_nodes(node))
    return False


def inspect(source):
    tree = ast.parse(source)
    lines = source.split("\n")
    markers = []

    def warn(node, code, message):
        if len(markers) >= 500:
            return
        line = lines[node.lineno - 1]
        # AST columns are bytes, markers count UTF-16 units. Use the original
        # identifier since Python normalizes names before storing them.
        start = len(line.encode()[:node.col_offset].decode())
        match = re.match(r"(?:async\s+)?(?:class|def)\s+([^\s:(\[]+)", line[start:])
        if not match:
            return
        column = 1 + len(line[:start + match.start(1)].encode("utf-16-le")) // 2
        markers.append(dict(code=code, message=message, severity=4, source="Python",
                            startLineNumber=node.lineno, endLineNumber=node.lineno,
                            startColumn=column, endColumn=column + len(match[1].encode("utf-16-le")) // 2))

    dataclasses = {"dataclass"}
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom) and stmt.module == "dataclasses":
            dataclasses.update(a.asname or a.name for a in stmt.names if a.name == "dataclass")

    for scope in ast.walk(tree):
        if not isinstance(scope, (ast.Module, ast.ClassDef, *METHOD)):
            continue
        classes = set()
        methods = set()
        for node in scope.body:
            if isinstance(node, ast.ClassDef):
                if node.name in classes:
                    warn(node, "duplicate-class", f"Class '{node.name}' is already defined in this scope")
                classes.add(node.name)
                if needs_init(node, dataclasses):
                    warn(node, "missing-init", "Class has no '__init__' method")
            elif isinstance(scope, ast.ClassDef) and isinstance(node, METHOD):
                decorators = {name(d) for d in node.decorator_list}
                if decorators & {"overload", "setter", "getter", "deleter", "register"}:
                    continue
                if node.name in methods:
                    warn(node, "duplicate-method", f"Method '{node.name}' is already defined in this class")
                methods.add(node.name)
                if node.name == "__init__" and returns_value(node):
                    warn(node, "init-return", "'__init__' must not return a value other than None")
                if "staticmethod" in decorators:
                    continue
                args = node.args.posonlyargs + node.args.args
                if not args and node.args.vararg:
                    continue
                receiver = "cls" if "classmethod" in decorators or node.name in (
                    "__new__", "__init_subclass__", "__class_getitem__") else "self"
                if not args or args[0].arg != receiver:
                    warn(node, "missing-" + receiver, f"First parameter of '{node.name}' should be '{receiver}'")
    return markers


if __name__ == "__main__":
    try:
        result = inspect(sys.stdin.buffer.read().decode("utf-8"))
    except (SyntaxError, ValueError, RecursionError):
        result = []
    print(json.dumps(result))
