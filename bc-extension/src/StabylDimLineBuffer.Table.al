/// <summary>
/// Temporary buffer behind the dimensionSetLines part of the journalLines API.
/// Each row inserted through the API is applied to the parent journal line's dimension set.
/// </summary>
table 50100 "Stabyl Dim. Line Buffer"
{
    Caption = 'Stabyl Dimension Line Buffer';
    TableType = Temporary;
    DataClassification = SystemMetadata;

    fields
    {
        field(1; "Journal Template Name"; Code[10]) { Caption = 'Journal Template Name'; }
        field(2; "Journal Batch Name"; Code[10]) { Caption = 'Journal Batch Name'; }
        field(3; "Journal Line No."; Integer) { Caption = 'Journal Line No.'; }
        field(4; "Dimension Code"; Code[20]) { Caption = 'Dimension Code'; }
        field(5; "Dimension Value Code"; Code[20]) { Caption = 'Dimension Value Code'; }
    }

    keys
    {
        key(PK; "Journal Template Name", "Journal Batch Name", "Journal Line No.", "Dimension Code") { Clustered = true; }
    }
}
