namespace Mica.Models;

// 取景中心按已校正方向的工作图归一化；Zoom=1 为居中覆盖正方形。
public sealed record NotebookCoverCrop(double X = 0.5, double Y = 0.5, double Zoom = 1);
