/// <summary>
/// Assign to the Stabyl integration's Microsoft Entra application in Business Central,
/// together with D365 AUTOMATION (journal posting, G/L, dimensions, currencies).
/// </summary>
permissionset 50100 "STABYL POSTING"
{
    Assignable = true;
    Caption = 'Stabyl posting API';

    Permissions =
        table "Stabyl Dim. Line Buffer" = X,
        tabledata "Stabyl Dim. Line Buffer" = RIMD,
        codeunit "Stabyl Posting Mgt." = X,
        codeunit "Stabyl Deep Insert Ctx" = X,
        page "Stabyl Journal Line API" = X,
        page "Stabyl Dim. Line API" = X,
        page "Stabyl Journal Batch API" = X,
        page "Stabyl G/L Account API" = X,
        page "Stabyl Dimension API" = X,
        page "Stabyl Dimension Value API" = X,
        page "Stabyl Currency API" = X,
        page "Stabyl Exchange Rate API" = X,
        page "Stabyl G/L Setup API" = X,
        page "Stabyl G/L Entry API" = X,
        tabledata "G/L Entry" = R;
}
