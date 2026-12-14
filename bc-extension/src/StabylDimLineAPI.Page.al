/// <summary>Deep-insert part of journalLines: { "code": "PRODUCT", "valueCode": "OTC" }.</summary>
page 50101 "Stabyl Dim. Line API"
{
    PageType = API;
    APIPublisher = 'stabyl';
    APIGroup = 'posting';
    APIVersion = 'v1.0';
    EntityName = 'dimensionSetLine';
    EntitySetName = 'dimensionSetLines';
    EntityCaption = 'Dimension Set Line';
    EntitySetCaption = 'Dimension Set Lines';
    SourceTable = "Stabyl Dim. Line Buffer";
    SourceTableTemporary = true;
    ODataKeyFields = "Dimension Code";
    DelayedInsert = true;
    Extensible = false;

    layout
    {
        area(Content)
        {
            repeater(Lines)
            {
                field(code; Rec."Dimension Code") { Caption = 'Code'; }
                field(valueCode; Rec."Dimension Value Code") { Caption = 'Value Code'; }
            }
        }
    }

    trigger OnInsertRecord(BelowxRec: Boolean): Boolean
    var
        StabylPostingMgt: Codeunit "Stabyl Posting Mgt.";
        DeepInsertCtx: Codeunit "Stabyl Deep Insert Ctx";
        TemplateName: Code[10];
        BatchName: Code[10];
        LineNo: Integer;
    begin
        TemplateName := Rec."Journal Template Name";
        BatchName := Rec."Journal Batch Name";
        LineNo := Rec."Journal Line No.";
        if (TemplateName = '') or (BatchName = '') or (LineNo = 0) then
            DeepInsertCtx.GetCurrentLine(TemplateName, BatchName, LineNo); // deep insert: the parent line just inserted
        StabylPostingMgt.ApplyDimension(TemplateName, BatchName, LineNo, Rec."Dimension Code", Rec."Dimension Value Code");
        exit(true);
    end;
}
