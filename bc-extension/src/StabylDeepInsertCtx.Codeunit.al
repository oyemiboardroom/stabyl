/// <summary>
/// Remembers the journal line just inserted through the journalLines API, so that the
/// deep-inserted dimensionSetLines for that line can find it. The parent page keeps its key
/// fields in page variables, so the platform's SubPageLink can hand the child blank keys.
/// </summary>
codeunit 50101 "Stabyl Deep Insert Ctx"
{
    SingleInstance = true;
    Access = Internal;

    var
        CurrTemplateName: Code[10];
        CurrBatchName: Code[10];
        CurrLineNo: Integer;

    procedure SetCurrentLine(TemplateName: Code[10]; BatchName: Code[10]; LineNo: Integer)
    begin
        CurrTemplateName := TemplateName;
        CurrBatchName := BatchName;
        CurrLineNo := LineNo;
    end;

    procedure GetCurrentLine(var TemplateName: Code[10]; var BatchName: Code[10]; var LineNo: Integer)
    begin
        TemplateName := CurrTemplateName;
        BatchName := CurrBatchName;
        LineNo := CurrLineNo;
    end;
}
