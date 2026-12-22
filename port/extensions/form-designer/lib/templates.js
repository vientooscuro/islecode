'use strict';
// New forms, as each toolkit's own designer writes an empty one, with the class that goes with it.
const { checkName } = require('./util');

const lines = (...list) => list.join('\n') + '\n';
const crlf = text => text.replace(/\n/g, '\r\n');

const builder = fmx => name => {
	const cls = `T${name}`, ext = fmx ? 'fmx' : 'dfm';
	const form = fmx
		? lines(`object ${name}: ${cls}`, '  Left = 0', '  Top = 0', `  Caption = '${name}'`, '  ClientHeight = 480', '  ClientWidth = 640', '  FormFactor.Width = 320', '  FormFactor.Height = 480', '  FormFactor.Devices = [Desktop]', '  DesignerMasterStyle = 0', 'end')
		: lines(`object ${name}: ${cls}`, '  Left = 0', '  Top = 0', `  Caption = '${name}'`, '  ClientHeight = 441', '  ClientWidth = 624', '  Color = clBtnFace', '  Font.Charset = DEFAULT_CHARSET', '  Font.Color = clWindowText', '  Font.Height = -12', "  Font.Name = 'Segoe UI'", '  Font.Style = []', '  TextHeight = 15', 'end');
	const rule = '//---------------------------------------------------------------------------', unit = `${name}Unit`;
	return {
		[`${unit}.${ext}`]: crlf(form),
		[`${unit}.h`]: crlf(lines(rule, `#ifndef ${unit}H`, `#define ${unit}H`, rule, ...(fmx ? ['#include <System.Classes.hpp>', '#include <FMX.Controls.hpp>', '#include <FMX.Forms.hpp>', '#include <FMX.Types.hpp>'] : ['#include <System.Classes.hpp>', '#include <Vcl.Controls.hpp>', '#include <Vcl.StdCtrls.hpp>', '#include <Vcl.Forms.hpp>']), rule, `class ${cls} : public TForm`, '{', '__published:\t// IDE-managed Components', 'private:\t// User declarations', 'public:\t\t// User declarations', `\t__fastcall ${cls}(TComponent* Owner);`, '};', rule, `extern PACKAGE ${cls} *${name};`, rule, '#endif')),
		[`${unit}.cpp`]: crlf(lines(rule, '', `#include <${fmx ? 'fmx' : 'vcl'}.h>`, '#pragma hdrstop', '', `#include "${unit}.h"`, rule, '#pragma package(smart_init)', `#pragma resource "*.${ext}"`, `${cls} *${name};`, rule, `__fastcall ${cls}::${cls}(TComponent* Owner)`, '\t: TForm(Owner)', '{', '}', rule)),
	};
};

const TEMPLATES = {
	vcl: { label: 'C++Builder VCL Form', detail: '.dfm with its .h and .cpp', make: builder(false) },
	fmx: { label: 'C++Builder FireMonkey Form', detail: '.fmx with its .h and .cpp', make: builder(true) },
	winforms: { label: 'Windows Form', detail: '.cs with its .Designer.cs', make: (name, space) => ({
		[`${name}.Designer.cs`]: lines(`namespace ${space}`, '{', `    partial class ${name}`, '    {', '        /// <summary>', '        /// Required designer variable.', '        /// </summary>', '        private System.ComponentModel.IContainer components = null;', '', '        /// <summary>', '        /// Clean up any resources being used.', '        /// </summary>', '        /// <param name="disposing">true if managed resources should be disposed; otherwise, false.</param>', '        protected override void Dispose(bool disposing)', '        {', '            if (disposing && (components != null))', '            {', '                components.Dispose();', '            }', '            base.Dispose(disposing);', '        }', '', '        #region Windows Form Designer generated code', '', '        /// <summary>', '        /// Required method for Designer support - do not modify', '        /// the contents of this method with the code editor.', '        /// </summary>', '        private void InitializeComponent()', '        {', '            this.SuspendLayout();', '            // ', `            // ${name}`, '            // ', '            this.AutoScaleDimensions = new System.Drawing.SizeF(7F, 15F);', '            this.AutoScaleMode = System.Windows.Forms.AutoScaleMode.Font;', '            this.ClientSize = new System.Drawing.Size(800, 450);', `            this.Name = "${name}";`, `            this.Text = "${name}";`, '            this.ResumeLayout(false);', '        }', '', '        #endregion', '    }', '}'),
		[`${name}.cs`]: lines('using System;', 'using System.Windows.Forms;', '', `namespace ${space}`, '{', `    public partial class ${name} : Form`, '    {', `        public ${name}()`, '        {', '            InitializeComponent();', '        }', '    }', '}'),
	}) },
	avalonia: { label: 'Avalonia Window', detail: '.axaml with its .axaml.cs', make: (name, space) => ({
		[`${name}.axaml`]: lines('<Window xmlns="https://github.com/avaloniaui"', '        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"', '        xmlns:d="http://schemas.microsoft.com/expression/blend/2008"', '        xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"', '        mc:Ignorable="d" d:DesignWidth="800" d:DesignHeight="450"', `        x:Class="${space}.${name}"`, `        Title="${name}">`, '    <StackPanel Margin="16" Spacing="8">', '    </StackPanel>', '</Window>'),
		[`${name}.axaml.cs`]: lines('using Avalonia.Controls;', '', `namespace ${space};`, '', `public partial class ${name} : Window`, '{', `    public ${name}()`, '    {', '        InitializeComponent();', '    }', '}'),
	}) },
	qt: { label: 'Qt Widget', detail: '.ui with its .h and .cpp', make: name => {
		const file = name.toLowerCase();
		return {
			[`${file}.ui`]: lines('<?xml version="1.0" encoding="UTF-8"?>', '<ui version="4.0">', ` <class>${name}</class>`, ` <widget class="QWidget" name="${name}">`, '  <property name="geometry">', '   <rect>', '    <x>0</x>', '    <y>0</y>', '    <width>640</width>', '    <height>480</height>', '   </rect>', '  </property>', '  <property name="windowTitle">', `   <string>${name}</string>`, '  </property>', ' </widget>', ' <resources/>', ' <connections/>', '</ui>'),
			[`${file}.h`]: lines(`#ifndef ${name.toUpperCase()}_H`, `#define ${name.toUpperCase()}_H`, '', '#include <QWidget>', '', 'QT_BEGIN_NAMESPACE', 'namespace Ui {', `class ${name};`, '}', 'QT_END_NAMESPACE', '', `class ${name} : public QWidget`, '{', '    Q_OBJECT', '', 'public:', `    explicit ${name}(QWidget *parent = nullptr);`, `    ~${name}();`, '', 'private:', `    Ui::${name} *ui;`, '};', '', `#endif // ${name.toUpperCase()}_H`),
			[`${file}.cpp`]: lines(`#include "${file}.h"`, `#include "ui_${file}.h"`, '', `${name}::${name}(QWidget *parent)`, '    : QWidget(parent)', `    , ui(new Ui::${name})`, '{', '    ui->setupUi(this);', '}', '', `${name}::~${name}()`, '{', '    delete ui;', '}'),
		};
	} },
	fxml: { label: 'JavaFX View', detail: '.fxml with its controller', make: (name, space) => ({
		[`${name}.fxml`]: lines('<?xml version="1.0" encoding="UTF-8"?>', '', '<?import javafx.scene.layout.AnchorPane?>', '', `<AnchorPane prefHeight="400.0" prefWidth="600.0" xmlns="http://javafx.com/javafx" xmlns:fx="http://javafx.com/fxml/1" fx:controller="${space ? `${space}.` : ''}${name}Controller">`, '   <children>', '   </children>', '</AnchorPane>'),
		[`${name}Controller.java`]: lines(...(space ? [`package ${space};`, ''] : []), 'import javafx.fxml.FXML;', '', `public class ${name}Controller {`, '    @FXML', '    private void initialize() {', '    }', '}'),
	}) },
	swing: { label: 'Swing Form', detail: 'IntelliJ IDEA .form with its class', make: (name, space) => ({
		[`${name}.form`]: lines('<?xml version="1.0" encoding="UTF-8"?>', `<form xmlns="http://www.intellij.com/uidesigner/form/" version="1" bind-to-class="${space ? `${space}.` : ''}${name}">`, '  <grid id="27dc6" binding="contentPane" layout-manager="GridLayoutManager" row-count="1" column-count="1" same-size-horizontally="false" same-size-vertically="false" hgap="-1" vgap="-1">', '    <margin top="10" left="10" bottom="10" right="10"/>', '    <constraints>', '      <xy x="20" y="20" width="500" height="400"/>', '    </constraints>', '    <properties/>', '    <border type="none"/>', '    <children/>', '  </grid>', '</form>'),
		[`${name}.java`]: lines(...(space ? [`package ${space};`, ''] : []), 'import javax.swing.*;', '', `public class ${name} {`, '    private JPanel contentPane;', '}'),
	}) },
};

/** The files of a new form by name; the first is the form. `space` is its package or namespace. */
function newForm(kind, name, space) { return TEMPLATES[kind].make(checkName(name), space); }
/** The Java package of a folder, from the usual source roots. */
const packageOf = folder => /\/(?:src\/(?:main|test)\/(?:java|resources|kotlin)|src)\/(.+?)\/?$/.exec(folder)?.[1].replaceAll('/', '.') ?? '';
/** The namespace of a folder's C# files, or a name made of the project's. */
const namespaceOf = (texts, project) => texts.map(text => /^\s*namespace\s+([\w.]+)/m.exec(text)?.[1]).find(Boolean) ?? (project.replace(/[^\w.]/g, '_').replace(/^(?=\d)/, '_') || 'App');

module.exports = { TEMPLATES, newForm, packageOf, namespaceOf };
