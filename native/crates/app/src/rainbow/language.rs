//! What the scope walker (`scopes.rs`) reads of each language: a table of the node kinds that open a scope, bind a
//! name or hold an identifier that is no variable. A kind without a row reads its children; a row lists the fields that
//! differ and what the other children get.

use std::sync::{Arc, OnceLock};

use treesitter::tree_sitter::Language;

use crate::languages::rainbow_grammar;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ScopeKind {
    /// Parameters and locals with colors of their own.
    Function,
    /// A lambda or closure: its names get their colors together with those of the function around it.
    Closure,
    Block,
    /// Its names are attributes, which a function inside does not see.
    Class,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Bind {
    Variable,
    Parameter,
    /// An import, a function or a class: shadows a variable and has no color.
    Plain,
    /// Python's `global` and `nonlocal`: the name is that of a scope further out.
    Global,
    Nonlocal,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    /// What the node itself got: a part of a pattern in a pattern, of an expression in an expression.
    Inherit,
    Read,
    /// Read in the scope around: a default value, an annotation.
    Outer,
    /// No variable: an attribute, a keyword argument's name, a label.
    Skip,
    /// Binds in the scope here.
    Here(Bind),
    /// Binds in the function, closure or class around.
    Hoist(Bind),
    /// The name of the function or class itself: a plain one in the scope around.
    Name,
    /// A JSX tag: a lower-case one is an HTML element.
    Element,
    /// Python's decorator, drawn in one color but for its arguments.
    Decorator,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Special {
    None,
    /// An identifier.
    Identifier,
    /// An identifier in a pattern only: `type_identifier` names a class where it binds and a type elsewhere.
    BoundIdentifier,
    /// `a.b` in a pattern is a value, `a` a name.
    Path,
    /// With an alias the name itself is not bound.
    Aliased,
    /// The names are visible after the node: Rust's `let`.
    Sequential,
    /// `for (const x of xs)` binds, `for (x of xs)` assigns.
    Loop,
    /// A variable whose value is a function is one.
    Declarator,
    /// Rust's macro arguments are tokens: fields, paths and keys are told by the text around them.
    Tokens,
    /// Ends a `Decorator`.
    Arguments,
}

#[derive(Clone, Copy)]
pub struct Rule {
    kind: &'static str,
    pub scope: Option<ScopeKind>,
    /// The first named child, whatever its field.
    pub first: Option<Mode>,
    fields: &'static [(&'static str, Mode)],
    pub rest: Mode,
    pub special: Special,
}

impl Rule {
    const fn rest(mut self, mode: Mode) -> Rule {
        self.rest = mode;
        self
    }

    const fn opens(mut self, scope: ScopeKind) -> Rule {
        self.scope = Some(scope);
        self
    }

    const fn first(mut self, mode: Mode) -> Rule {
        self.first = Some(mode);
        self
    }

    const fn special(mut self, special: Special) -> Rule {
        self.special = special;
        self
    }
}

const fn node(kind: &'static str, fields: &'static [(&'static str, Mode)]) -> Rule {
    Rule { kind, scope: None, first: None, fields, rest: Read, special: Special::None }
}

const fn pattern(kind: &'static str) -> Rule {
    node(kind, &[]).rest(Inherit)
}

const fn skipped(kind: &'static str) -> Rule {
    node(kind, &[]).rest(Skip)
}

const fn block(kind: &'static str) -> Rule {
    node(kind, &[]).opens(Block)
}

use Bind::{Global, Nonlocal, Parameter, Plain, Variable};
use Mode::{Decorator, Element, Here, Hoist, Inherit, Name, Outer, Read, Skip};
use ScopeKind::{Block, Class, Closure, Function};

static PYTHON: &[Rule] = &[
    pattern("identifier").special(Special::Identifier),
    node("function_definition", &[("name", Name), ("return_type", Outer)]).opens(Function),
    node("lambda", &[]).opens(Closure),
    node("class_definition", &[("name", Name), ("superclasses", Outer)]).opens(Class),
    node("parameters", &[]).rest(Here(Parameter)),
    node("lambda_parameters", &[]).rest(Here(Parameter)),
    node("default_parameter", &[("name", Inherit), ("value", Outer)]),
    node("typed_default_parameter", &[("name", Inherit), ("type", Outer), ("value", Outer)]),
    node("typed_parameter", &[("type", Outer)]).rest(Inherit),
    node("type_parameter", &[]).rest(Here(Plain)),
    pattern("type"),
    node("constrained_type", &[]).first(Inherit),
    pattern("splat_type"),
    block("list_comprehension"),
    block("set_comprehension"),
    block("dictionary_comprehension"),
    block("generator_expression"),
    node("for_in_clause", &[("left", Here(Variable))]),
    node("assignment", &[("left", Hoist(Variable))]),
    node("augmented_assignment", &[("left", Hoist(Variable))]),
    node("named_expression", &[("name", Hoist(Variable))]),
    node("for_statement", &[("left", Hoist(Variable))]),
    // `with a as b` and `except E as e` read their value, `case p as x` binds both.
    node("as_pattern", &[("alias", Hoist(Variable))]).rest(Inherit),
    pattern("as_pattern_target"),
    pattern("pattern_list"),
    pattern("tuple_pattern"),
    pattern("list_pattern"),
    pattern("list_splat_pattern"),
    pattern("dictionary_splat_pattern"),
    pattern("tuple"),
    pattern("list"),
    pattern("parenthesized_expression"),
    node("global_statement", &[]).rest(Hoist(Global)),
    node("nonlocal_statement", &[]).rest(Hoist(Nonlocal)),
    node("case_pattern", &[]).rest(Hoist(Variable)),
    pattern("union_pattern"),
    pattern("splat_pattern"),
    node("dict_pattern", &[("key", Read)]).rest(Inherit),
    pattern("class_pattern").first(Read),
    pattern("keyword_pattern").first(Skip),
    skipped("dotted_name").first(Inherit).special(Special::Path),
    node("import_statement", &[]).rest(Hoist(Plain)),
    node("import_from_statement", &[("module_name", Skip)]).rest(Hoist(Plain)),
    skipped("future_import_statement"),
    node("aliased_import", &[("name", Skip), ("alias", Inherit)]),
    node("type_alias_statement", &[("left", Hoist(Plain))]),
    node("attribute", &[("attribute", Skip)]),
    node("keyword_argument", &[("name", Skip)]),
    node("decorator", &[]).rest(Decorator),
    node("argument_list", &[]).special(Special::Arguments),
    pattern("ERROR"),
];

/// JavaScript, TypeScript and TSX: each grammar has the kinds it knows of these.
static JAVASCRIPT: &[Rule] = &[
    pattern("identifier").special(Special::Identifier),
    pattern("shorthand_property_identifier").special(Special::Identifier),
    pattern("shorthand_property_identifier_pattern").special(Special::Identifier),
    pattern("type_identifier").special(Special::BoundIdentifier),
    node("function_declaration", &[("name", Name)]).opens(Function),
    node("generator_function_declaration", &[("name", Name)]).opens(Function),
    node("function_signature", &[("name", Name)]).opens(Function),
    node("function_expression", &[("name", Here(Plain))]).opens(Function),
    node("generator_function", &[("name", Here(Plain))]).opens(Function),
    node("arrow_function", &[("parameter", Here(Parameter))]).opens(Function),
    node("method_definition", &[]).opens(Function),
    node("method_signature", &[]).opens(Function),
    node("abstract_method_signature", &[]).opens(Function),
    node("call_signature", &[]).opens(Function),
    node("construct_signature", &[]).opens(Function),
    node("function_type", &[]).opens(Function),
    node("constructor_type", &[]).opens(Function),
    node("class_static_block", &[]).opens(Closure),
    node("internal_module", &[("name", Name)]).opens(Closure),
    node("module", &[("name", Name)]).opens(Closure),
    node("formal_parameters", &[]).rest(Here(Parameter)),
    // A tuple type's `name`d members are required and optional parameters too.
    node("required_parameter", &[("pattern", Inherit), ("name", Skip)]),
    node("optional_parameter", &[("pattern", Inherit), ("name", Skip)]),
    node("assignment_pattern", &[("left", Inherit)]),
    node("object_assignment_pattern", &[("left", Inherit)]),
    pattern("object_pattern"),
    pattern("array_pattern"),
    pattern("rest_pattern"),
    node("pair_pattern", &[("value", Inherit)]),
    node("lexical_declaration", &[]).rest(Here(Variable)),
    node("variable_declaration", &[]).rest(Hoist(Variable)),
    node("variable_declarator", &[("name", Inherit)]).special(Special::Declarator),
    block("statement_block"),
    block("switch_body"),
    block("for_statement"),
    node("for_in_statement", &[("left", Read)]).opens(Block).special(Special::Loop),
    node("catch_clause", &[("parameter", Here(Variable))]).opens(Block),
    node("class_declaration", &[("name", Here(Plain))]),
    node("abstract_class_declaration", &[("name", Here(Plain))]),
    node("class", &[("name", Skip)]),
    node("enum_declaration", &[("name", Here(Plain))]),
    node("index_signature", &[("name", Skip)]),
    node("import_statement", &[]).rest(Here(Plain)),
    pattern("import_clause"),
    pattern("named_imports"),
    pattern("namespace_import"),
    pattern("import_require_clause"),
    pattern("import_specifier").special(Special::Aliased),
    node("import_alias", &[]).first(Here(Plain)).rest(Skip),
    node("export_specifier", &[("alias", Skip)]),
    skipped("namespace_export"),
    node("jsx_opening_element", &[("name", Element)]),
    node("jsx_closing_element", &[("name", Element)]),
    node("jsx_self_closing_element", &[("name", Element)]),
    pattern("ERROR"),
];

/// Items (`fn`, `const`, `use`) need no binding: no local of another function is in their scope.
static RUST: &[Rule] = &[
    pattern("identifier").special(Special::Identifier),
    pattern("shorthand_field_identifier").special(Special::BoundIdentifier),
    node("function_item", &[("name", Skip)]).opens(Function),
    node("function_signature_item", &[("name", Skip)]).opens(Function),
    node("function_type", &[]).opens(Function),
    node("closure_expression", &[]).opens(Closure),
    node("parameters", &[]).rest(Here(Parameter)),
    node("closure_parameters", &[]).rest(Here(Parameter)),
    node("parameter", &[("pattern", Inherit)]),
    block("block"),
    node("let_declaration", &[("pattern", Here(Variable))]).special(Special::Sequential),
    node("let_condition", &[("pattern", Here(Variable))]).special(Special::Sequential),
    // The names of `if let` are not those of its `else`.
    node("if_expression", &[("alternative", Outer)]).opens(Block),
    block("while_expression"),
    node("for_expression", &[("pattern", Here(Variable)), ("value", Outer)]).opens(Block),
    node("match_arm", &[("pattern", Here(Variable))]).opens(Block),
    node("match_pattern", &[("condition", Read)]).rest(Inherit),
    pattern("tuple_pattern"),
    pattern("slice_pattern"),
    pattern("reference_pattern"),
    pattern("ref_pattern"),
    pattern("mut_pattern"),
    pattern("captured_pattern"),
    pattern("or_pattern"),
    node("tuple_struct_pattern", &[("type", Read)]).rest(Inherit),
    node("struct_pattern", &[("type", Read)]).rest(Inherit),
    pattern("field_pattern"),
    skipped("scoped_identifier"),
    skipped("use_declaration"),
    skipped("extern_crate_declaration"),
    skipped("attribute_item"),
    skipped("inner_attribute_item"),
    skipped("macro_definition"),
    skipped("label"),
    skipped("lifetime"),
    node("const_item", &[("name", Skip)]),
    node("static_item", &[("name", Skip)]),
    node("mod_item", &[("name", Skip)]),
    node("enum_variant", &[("name", Skip)]),
    node("const_parameter", &[("name", Skip)]),
    node("macro_invocation", &[("macro", Skip)]),
    node("token_tree", &[]).special(Special::Tokens),
    pattern("ERROR"),
];

/// A `Rule` with its fields as the grammar's ids.
pub struct GrammarRule {
    pub rule: Rule,
    fields: Vec<(u16, Mode)>,
}

impl GrammarRule {
    pub fn field(&self, field: Option<u16>) -> Mode {
        let mode = field.and_then(|field| self.fields.iter().find(|(id, _)| *id == field));
        mode.map_or(self.rule.rest, |(_, mode)| *mode)
    }
}

pub struct Grammar {
    pub grammar: Arc<treesitter::Grammar>,
    rules: Vec<GrammarRule>,
    /// The row of each node kind id, `u8::MAX` without one.
    by_kind: Vec<u8>,
    /// A name starting in upper case in a pattern is a constant or a variant.
    pub constants_in_patterns: bool,
}

impl Grammar {
    fn new(grammar: treesitter::Grammar, rules: &[Rule], constants_in_patterns: bool) -> Grammar {
        let language: &Language = grammar.language();
        let field = |&(name, mode): &(&str, Mode)| Some((language.field_id_for_name(name)?.get(), mode));
        let compiled = rules.iter().map(|rule| GrammarRule { rule: *rule, fields: rule.fields.iter().filter_map(field).collect() }).collect();
        let row = |id: usize| {
            let kind = language.node_kind_for_id(id as u16).filter(|_| language.node_kind_is_named(id as u16));
            kind.and_then(|kind| rules.iter().position(|rule| rule.kind == kind)).map_or(u8::MAX, |row| row as u8)
        };
        let by_kind = (0..language.node_kind_count()).map(row).collect();
        Grammar { grammar: Arc::new(grammar), rules: compiled, by_kind, constants_in_patterns }
    }

    pub fn rule(&self, kind_id: u16) -> Option<&GrammarRule> {
        // ERROR's id is past the grammar's own.
        let row = match self.by_kind.get(kind_id as usize) {
            Some(&row) => row as usize,
            None => self.rules.len() - 1,
        };
        self.rules.get(row)
    }
}

/// A language with a grammar, loaded once for the process.
pub struct RainbowLanguage {
    ids: &'static [&'static str],
    grammar_name: &'static str,
    rules: &'static [Rule],
    loaded: OnceLock<Result<Grammar, String>>,
}

static LANGUAGES: [RainbowLanguage; 5] = [
    RainbowLanguage { ids: &["python"], grammar_name: "python", rules: PYTHON, loaded: OnceLock::new() },
    RainbowLanguage { ids: &["javascript", "javascriptreact"], grammar_name: "javascript", rules: JAVASCRIPT, loaded: OnceLock::new() },
    RainbowLanguage { ids: &["typescript"], grammar_name: "typescript", rules: JAVASCRIPT, loaded: OnceLock::new() },
    RainbowLanguage { ids: &["typescriptreact"], grammar_name: "tsx", rules: JAVASCRIPT, loaded: OnceLock::new() },
    RainbowLanguage { ids: &["rust"], grammar_name: "rust", rules: RUST, loaded: OnceLock::new() },
];

impl RainbowLanguage {
    pub fn of(language_id: &str) -> Option<&'static RainbowLanguage> {
        LANGUAGES.iter().find(|language| language.ids.contains(&language_id))
    }

    /// Compiles the grammar on its first use: never on the main thread.
    pub fn load(&self) -> Result<&Grammar, &String> {
        let load = || rainbow_grammar(self.grammar_name).map(|grammar| Grammar::new(grammar, self.rules, self.grammar_name == "rust"));
        self.loaded.get_or_init(load).as_ref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A misspelled kind or field would be ignored silently.
    #[test]
    fn every_rainbow_rule_names_a_kind_and_fields_of_a_grammar() {
        for rules in [PYTHON, JAVASCRIPT, RUST] {
            let grammars: Vec<&Grammar> = LANGUAGES.iter().filter(|language| std::ptr::eq(language.rules, rules)).map(|language| language.load().unwrap()).collect();
            assert!(!grammars.is_empty());
            let languages: Vec<&Language> = grammars.iter().map(|grammar| grammar.grammar.language()).collect();
            for rule in rules.iter().filter(|rule| rule.kind != "ERROR") {
                assert!(languages.iter().any(|language| language.id_for_node_kind(rule.kind, true) != 0), "{}", rule.kind);
                for (field, _) in rule.fields {
                    assert!(languages.iter().any(|language| language.field_id_for_name(field).is_some()), "{}.{field}", rule.kind);
                }
            }
            assert_eq!(rules.last().unwrap().kind, "ERROR");
        }
    }
}
