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


def init_fields(cls, dataclasses):
    if cls.keywords or any(name(base) != "object" for base in cls.bases):
        return []
    for decorator in cls.decorator_list:
        # Unknown class decorators may also synthesize constructors.
        if name(decorator) not in dataclasses or not isinstance(decorator, ast.Call):
            return []
        if not any(k.arg == "init" and isinstance(k.value, ast.Constant) and k.value.value is False
                   for k in decorator.keywords):
            return []
    fields = []
    for item in cls.body:
        if isinstance(item, METHOD) and item.name in ("__init__", "__new__"):
            return []
        if isinstance(item, ast.Assign) and any(name(t) == "__init__" for t in item.targets):
            return []
        if isinstance(item, ast.AnnAssign) and item.value is None and isinstance(item.target, ast.Name):
            if name(item.annotation) != "ClassVar" and not item.target.id.startswith("__"):
                fields.append(item.target.id)
    return fields


def value_returns(method):
    pending = list(method.body)
    while pending:
        node = pending.pop()
        if isinstance(node, ast.Return) and node.value is not None:
            if not isinstance(node.value, ast.Constant) or node.value.value is not None:
                yield node
        if not isinstance(node, (*METHOD, ast.ClassDef, ast.Lambda)):
            pending.extend(ast.iter_child_nodes(node))



def units(text):
    return len(text.encode("utf-16-le")) // 2


def edit(line, start, end, text):
    return dict(range=dict(startLineNumber=line, endLineNumber=line,
                           startColumn=start, endColumn=end), text=text)


def constructor(cls, fields, lines):
    body = cls.body[0]
    indent = lines[body.lineno - 1].encode()[:body.col_offset].decode()
    outer = lines[cls.lineno - 1].encode()[:cls.col_offset].decode()
    step = indent[len(outer):]
    if not step or not indent.isspace() or "self" in fields or len(fields) != len(set(fields)):
        return []
    if any(isinstance(n, ast.Assign) and any(name(t) == "__slots__" for t in n.targets) for n in cls.body):
        return []
    if any(isinstance(d, ast.Call) and any(k.arg == "frozen" for k in d.keywords) for d in cls.decorator_list):
        return []
    text = f"\n\n{indent}def __init__(self, {', '.join(fields)}):"
    text += "".join(f"\n{indent}{step}self.{field} = {field}" for field in fields)
    end = 1 + units(lines[cls.end_lineno - 1].rstrip("\r"))
    return [edit(cls.end_lineno, end, end, text)]


def return_edits(returns, lines):
    edits = []
    for node in returns:
        if node.lineno != node.end_lineno:
            return []
        line = lines[node.lineno - 1].encode()
        start = 1 + units(line[:node.col_offset].decode())
        end = 1 + units(line[:node.end_col_offset].decode())
        expression = line[node.col_offset + len("return"):node.end_col_offset].decode().strip()
        replacement = "return"
        if not isinstance(node.value, ast.Constant):
            # Keep side effects and early exit, including a one-line suite.
            indent = line[:node.col_offset].decode()
            separator = "\n" + indent if indent.isspace() else "; "
            replacement = expression + separator + "return"
        edits.append(edit(node.lineno, start, end, replacement))
    return edits


def inspect(source):
    tree = ast.parse(source)
    lines = source.split("\n")
    markers = []

    reserved = {getattr(n, "name", None) or name(n) for n in ast.walk(tree)}
    reserved.update(n.asname or n.name.split(".")[0] for n in ast.walk(tree) if isinstance(n, ast.alias))
    suffix = {}

    def warn(node, code, message, title=None, edits=None):
        if len(markers) >= 500:
            return
        line = lines[node.lineno - 1]
        # AST columns are bytes, markers count UTF-16 units. Use the original
        # identifier since Python normalizes names before storing them.
        start = len(line.encode()[:node.col_offset].decode())
        match = re.match(r"(?:async\s+)?(?:class|def)\s+([^\s:(\[]+)", line[start:])
        if not match:
            return
        column = 1 + units(line[:start + match.start(1)])
        end = column + units(match[1])
        if code.startswith("duplicate-"):
            i = suffix.get(node.name, 2)
            while f"{node.name}_{i}" in reserved:
                i += 1
            suffix[node.name] = i + 1
            new_name = f"{node.name}_{i}"
            title = f"Rename '{node.name}' to '{new_name}'"
            edits = [edit(node.lineno, column, end, new_name)]
        elif code in ("missing-self", "missing-cls"):
            receiver = code.split("-")[1]
            args = node.args
            params = args.posonlyargs + args.args + args.kwonlyargs + [args.vararg, args.kwarg]
            opening = re.match(r"\s*\(", line[start + match.end(1):])
            # A differently named first parameter may already be the receiver.
            positional = args.posonlyargs + args.args
            uses_receiver = any(isinstance(n, ast.Name) and n.id == receiver and isinstance(n.ctx, ast.Load)
                                for stmt in node.body for n in ast.walk(stmt))
            if opening and (not positional or uses_receiver) and not any(p and p.arg == receiver for p in params):
                position = end + units(opening[0])
                title = f"Add '{receiver}' as first parameter"
                edits = [edit(node.lineno, position, position, receiver + (", " if any(params) else ""))]
        fixes = [dict(title=title, edits=edits)] if edits else []
        markers.append(dict(code=code, message=message, severity=4, source="Python",
                            startLineNumber=node.lineno, endLineNumber=node.lineno,
                            startColumn=column, endColumn=end, fixes=fixes))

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
                if fields := init_fields(node, dataclasses):
                    warn(node, "missing-init", "Class has no '__init__' method",
                         f"Add '__init__' to class '{node.name}'", constructor(node, fields, lines))
            elif isinstance(scope, ast.ClassDef) and isinstance(node, METHOD):
                decorators = {name(d) for d in node.decorator_list}
                if decorators & {"overload", "setter", "getter", "deleter", "register"}:
                    continue
                if node.name in methods:
                    warn(node, "duplicate-method", f"Method '{node.name}' is already defined in this class")
                methods.add(node.name)
                if node.name == "__init__" and (returns := list(value_returns(node))):
                    warn(node, "init-return", "'__init__' must not return a value other than None",
                         "Remove return values from '__init__'", return_edits(returns, lines))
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
