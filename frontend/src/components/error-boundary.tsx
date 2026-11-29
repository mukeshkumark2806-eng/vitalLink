import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || "Unexpected application error" };
  }

  componentDidCatch(error: Error) {
    console.error("ErrorBoundary caught:", error);
  }

  private reload = () => {
    if (typeof window !== "undefined" && window.location?.reload) {
      window.location.reload();
      return;
    }
    this.setState({ hasError: false, message: "" });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <View style={styles.root}>
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.body}>{this.state.message}</Text>
        <Pressable onPress={this.reload} style={styles.button}>
          <Text style={styles.buttonText}>Reload VitalLink</Text>
        </Pressable>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    backgroundColor: "#F9F8F6",
    gap: 12,
  },
  title: {
    fontSize: 20,
    fontWeight: "800",
    color: "#1A1C1E",
  },
  body: {
    fontSize: 14,
    color: "#70767D",
    textAlign: "center",
    maxWidth: 340,
  },
  button: {
    marginTop: 8,
    paddingHorizontal: 20,
    height: 44,
    borderRadius: 12,
    backgroundColor: "#1C6562",
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "700",
  },
});
